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
    for op in ops
        .iter()
        .filter(|o| o.resource_type == "message" && matches!(o.change, Change::Tombstone))
    {
        let cid = &op.scope_id;
        let Some(ids) = deleted.remove(cid.as_str()) else {
            continue;
        };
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
        if count == 0 {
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
        rows.push(json!({"conversation":true,"deletion":true,"archiveOnly":archive,"workspace_id":workspace,"id":cid,
            "path":format!("{title} · {action}（本機 {count} 則）"),"body":lines.join("\n\n"),
            "remoteBody":action,"remoteRevision":op.new_revision_id,"revisions":revisions,"updated":chat["updated_at"]}));
    }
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
