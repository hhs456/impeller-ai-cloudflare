use super::*;
use crate::local_db::{conversation_by_id, sync_outbox};

// Rollback emits message tombstones before usage detaches. Workspace removal
// also emits parents before replies. Never move operations across group boundaries.
pub(in crate::local_db::sync_bundle) fn order(
    tx: &Transaction<'_>,
    ops: &mut [Operation],
) -> Result<(), Error> {
    let mut replies = HashSet::new();
    for op in ops.iter() {
        if op.resource_type != "message" {
            continue;
        }
        let reply = match &op.change {
            Change::Upsert(v) => v["role"] == "assistant",
            Change::Tombstone => tx
                .prepare_cached("SELECT 1 FROM messages WHERE id=?1 AND role='assistant'")?
                .exists([&op.resource_id])?,
            _ => false,
        };
        if reply {
            replies.insert(op.resource_id.clone());
        }
    }
    for group in ops.chunk_by_mut(|a, b| a.group_id.is_some() && a.group_id == b.group_id) {
        if !group
            .iter()
            .any(|o| o.resource_type == "message" && matches!(o.change, Change::Tombstone))
        {
            continue;
        }
        group.sort_by_key(|o| match (o.resource_type.as_str(), &o.change) {
            ("ai_call", Change::Tombstone) => 0,
            ("ai_call", Change::Upsert(v)) if v["messageId"].is_null() => 0,
            ("message", Change::Tombstone) if replies.contains(&o.resource_id) => 1,
            ("message", Change::Tombstone) => 2,
            _ => 3,
        });
    }
    Ok(())
}

// Only acknowledge identical, complete chat deletions. A workspace cascade
// or any pending edits outside the deletion group must still be reviewed.
pub(in crate::local_db::sync_bundle) fn matching_deletes(
    tx: &Transaction<'_>,
    ops: &[Operation],
) -> Result<HashSet<String>, Error> {
    let mut matched = HashSet::new();
    for op in ops
        .iter()
        .filter(|o| o.resource_type == "conversation" && matches!(o.change, Change::Tombstone))
    {
        let cid = &op.resource_id;
        let Some(group) = &op.group_id else { continue };
        let local: Option<String> = tx.query_row(
            "SELECT group_id FROM sync_outbox WHERE resource_type='conversation' AND resource_id=?1
             AND group_id IS NOT NULL AND json_extract(payload_json,'$.deleted')=1
             AND NOT EXISTS(SELECT 1 FROM conversations WHERE id=?1)",
            [cid], |r| r.get(0)).optional()?;
        let Some(local) = local else { continue };
        let mut stmt = tx.prepare(
            "SELECT resource_type,resource_id,scope_id,base_revision_id,
            group_id IS ?2 AND json_extract(payload_json,'$.deleted') IS 1 FROM sync_outbox
            WHERE group_id=?2 OR (resource_type='conversation' AND resource_id=?1)
            OR (resource_type IN ('message','ai_call') AND scope_id=?1)",
        )?;
        let mut keys = HashSet::new();
        let mut rows = stmt.query(params![cid, local])?;
        while let Some(row) = rows.next()? {
            if !row.get::<_, bool>(4)? {
                return Err(blocked(tx, op)?);
            }
            let key: (String, String, String, Option<String>) =
                (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
            if !keys.insert(key) {
                return Err(Error::Conflict);
            }
        }
        for o in ops.iter().filter(|o| o.group_id.as_ref() == Some(group)) {
            let related = match o.resource_type.as_str() {
                "conversation" => &o.resource_id == cid,
                "message" | "ai_call" => &o.scope_id == cid,
                _ => false,
            };
            if !related
                || !matches!(o.change, Change::Tombstone)
                || o.base_revision_id.is_none()
                || !keys.remove(&(
                    o.resource_type.clone(),
                    o.resource_id.clone(),
                    o.scope_id.clone(),
                    o.base_revision_id.clone(),
                ))
            {
                return Err(blocked(tx, op)?);
            }
            matched.insert(o.op_id.clone());
        }
        if !keys.is_empty() {
            return Err(blocked(tx, op)?);
        }
        tx.execute("DELETE FROM sync_outbox WHERE group_id=?1", [local])?;
    }
    Ok(matched)
}

pub(super) fn review(
    tx: &Transaction<'_>,
    ops: &[Operation],
    rows: &mut Vec<Value>,
) -> Result<(), Error> {
    let mut deleted: HashMap<&str, HashSet<&str>> = HashMap::new();
    let mut chats = HashSet::new();
    let mut workspaces = HashSet::new();
    for op in ops.iter().filter(|o| matches!(o.change, Change::Tombstone)) {
        match op.resource_type.as_str() {
            "message" => {
                deleted
                    .entry(&op.scope_id)
                    .or_default()
                    .insert(&op.resource_id);
            }
            "conversation" => {
                chats.insert(&op.resource_id);
            }
            "workspace" => {
                workspaces.insert(op.resource_id.as_str());
            }
            _ => (),
        }
    }
    for op in ops.iter().filter(|o| {
        matches!(o.change, Change::Tombstone)
            && (o.resource_type == "conversation"
                || (o.resource_type == "message" && !chats.contains(&o.scope_id)))
    }) {
        let whole = op.resource_type == "conversation";
        let cid = if whole { &op.resource_id } else { &op.scope_id };
        let ids = deleted.remove(cid.as_str()).unwrap_or_default();
        if !whole && ids.is_empty() {
            continue;
        }
        let Some(chat) = conversation_by_id(tx, cid).map_err(|_| Error::Invalid)? else {
            continue;
        };
        let workspace = chat["workspace_id"].as_str().ok_or(Error::Invalid)?;
        let mut lines = Vec::new();
        let mut count = 0;
        let mut revisions = Vec::new();
        let mut stmt=tx.prepare("SELECT m.id,m.role,m.content,m.created_at,m.revision_id,
            (SELECT group_concat(a.model,'、') FROM ai_calls a WHERE a.message_id=m.id),
            (SELECT substr(p.content,1,120) FROM messages p WHERE p.id=m.reply_to_message_id)
            FROM messages m WHERE m.conversation_id=?1 AND m.is_control=0 ORDER BY m.created_at,m.id")?;
        let mut messages = stmt.query([cid])?;
        while let Some(m) = messages.next()? {
            let id: String = m.get(0)?;
            if !ids.contains(id.as_str()) {
                continue;
            }
            count += 1;
            revisions.push(m.get::<_, String>(4)?);
            let role = if m.get::<_, String>(1)? == "user" {
                "你"
            } else {
                "AI 回覆"
            };
            let mut line = format!("{} · {}", role, m.get::<_, String>(3)?);
            if let Some(parent) = m.get::<_, Option<String>>(6)? {
                line.push_str(&format!("\n回覆給：{parent}"))
            }
            if let Some(models) = m.get::<_, Option<String>>(5)? {
                line.push_str(&format!("\n關聯 AI 用量：{models}"))
            }
            line.push_str(&format!("\n{}", m.get::<_, String>(2)?));
            lines.push(line);
        }
        let pending = whole && tx.prepare("SELECT 1 FROM sync_outbox WHERE resource_type='conversation' AND resource_id=?1")?.exists([cid])?;
        if count == 0 && !pending {
            continue;
        }
        let archive = workspaces.contains(workspace);
        let action = if archive {
            "刪除整個工作區及其內容"
        } else if chats.contains(cid) {
            "刪除整段對話"
        } else {
            "刪除以下訊息"
        };
        let title = chat["title"].as_str().ok_or(Error::Invalid)?;
        if pending {
            lines.insert(0, format!("本機對話：{title}（有尚未上傳的設定變更）"));
        }
        rows.push(json!({"pendingChat":pending,"chatRevision":crate::local_db::conversation_revision(tx,cid).map_err(|_|Error::Invalid)?,"conversation":true,"deletion":true,"archiveOnly":archive,"workspace_id":workspace,"id":cid,
            "path":format!("{title} · {action}（本機 {count} 則）"),"body":lines.join("\n\n"),
            "remoteBody":action,"remoteRevision":op.new_revision_id,"revisions":revisions,"updated":chat["updated_at"]}));
    }
    Ok(())
}

pub(super) fn stage_chat(tx: &Transaction<'_>, row: &Value) -> Result<(), Error> {
    let cid = row["id"].as_str().ok_or(Error::Invalid)?;
    let base: Option<String> = tx.query_row(
        "SELECT base_revision_id FROM sync_outbox WHERE resource_type='conversation' AND resource_id=?1 ORDER BY rowid LIMIT 1",
        [cid], |r| r.get(0))?;
    let base = base.ok_or(Error::Conflict)?;
    tx.execute(
        "UPDATE conversations SET revision_id=?2 WHERE id=?1",
        params![cid, base],
    )?;
    tx.execute(
        "DELETE FROM sync_outbox WHERE resource_type='conversation' AND resource_id=?1",
        [cid],
    )?;
    Ok(())
}

pub(super) fn resolve(
    tx: &Transaction<'_>,
    row: &Value,
    choice: Choice,
    token: &str,
) -> Result<(), Error> {
    let cid = row["id"].as_str().ok_or(Error::Invalid)?;
    match choice {
        Choice::Both => return Err(Error::Conflict),
        Choice::Remote => return Ok(()),
        Choice::Local if row["archiveOnly"] == true => {
            tx.execute("INSERT INTO local_meta(key,value) VALUES(?1,?2)",params![format!("sync_conflict:{token}:deleted:{cid}"),json!({"local":row,"remoteBody":row["remoteBody"],"remoteRevision":row["remoteRevision"]}).to_string()])?;
            return Ok(());
        }
        Choice::Local => (),
    }
    // A new independent conversation preserves branches without duplicating usage or approvals.
    let workspace = row["workspace_id"].as_str().ok_or(Error::Invalid)?;
    let copy = new_id("chat");
    let rev = new_id("rev");
    let group = new_id("group");
    if tx.execute("INSERT INTO conversations(id,workspace_id,title,subtitle,model,notes_enabled,web_enabled,revision_id)
        SELECT ?1,workspace_id,substr(title,1,93)||'（保留副本）',subtitle,model,notes_enabled,web_enabled,?2
        FROM conversations WHERE id=?3 AND workspace_id=?4",params![copy,rev,cid,workspace])?!=1{return Err(Error::Conflict)}
    let chat = conversation_by_id(tx, &copy)
        .map_err(|_| Error::Invalid)?
        .ok_or(Error::Invalid)?;
    sync_outbox::record_operation(
        tx,
        "conversation",
        &copy,
        workspace,
        None,
        &rev,
        &chat,
        Some(&group),
    )
    .map_err(|_| Error::Invalid)?;
    let ids=tx.prepare("SELECT id FROM messages WHERE conversation_id=?1 AND is_control=0 ORDER BY created_at,id")?
        .query_map([cid],|r|r.get::<_,String>(0))?.collect::<Result<Vec<_>,_>>()?;
    let map: HashMap<_, _> = ids.iter().map(|id| (id, new_id("msg"))).collect();
    for id in &ids {
        let (parent, selected): (Option<String>, Option<String>) = tx.query_row(
            "SELECT reply_to_message_id,selected_reply_id FROM messages WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let remap = |v: Option<String>| v.map(|s| map.get(&s).ok_or(Error::Conflict)).transpose();
        tx.execute("INSERT INTO messages(id,conversation_id,role,content,sources,reasoning,reply_to_message_id,selected_reply_id,created_at)
            SELECT ?1,?2,role,content,sources,reasoning,?3,?4,created_at FROM messages WHERE id=?5",params![map[id],copy,remap(parent)?,remap(selected)?,id])?;
        sync_outbox::record_message(tx, &map[id], &group).map_err(|_| Error::Invalid)?;
    }
    Ok(())
}
