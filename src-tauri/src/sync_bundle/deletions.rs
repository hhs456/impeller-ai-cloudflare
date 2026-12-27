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

// Compare absent chats without changing the outbox. Only a complete, isolated
// deletion can be reconciled without replaying the now absent parent.
pub(super) fn absent_chats(
    tx: &Transaction<'_>,
    ops: &[Operation],
    rows: &mut Vec<Value>,
) -> Result<(HashSet<String>, Vec<String>), Error> {
    let mut matched = HashSet::new();
    let mut automatic = Vec::new();
    for op in ops
        .iter()
        .filter(|o| o.resource_type == "conversation" && matches!(o.change, Change::Tombstone))
    {
        let cid = &op.resource_id;
        if tx
            .prepare("SELECT 1 FROM conversations WHERE id=?1")?
            .exists([cid])?
        {
            continue;
        }
        let Some(group) = &op.group_id else { continue };
        let mut remote = Vec::new();
        let mut isolated = true;
        for o in ops {
            let related = match o.resource_type.as_str() {
                "conversation" => &o.resource_id == cid,
                "message" | "ai_call" => &o.scope_id == cid,
                _ => false,
            };
            if o.group_id.as_ref() == Some(group) {
                if !related
                    || !matches!(o.change, Change::Tombstone)
                    || o.base_revision_id.is_none()
                {
                    isolated = false;
                }
                remote.push(o);
            } else if related {
                isolated = false;
            }
        }
        if !isolated {
            continue;
        }
        if remote
            .iter()
            .filter(|o| o.resource_type == "conversation")
            .count()
            != 1
        {
            return Err(Error::Invalid);
        }
        let mut stmt=tx.prepare("SELECT op_id,resource_type,resource_id,scope_id,base_revision_id,new_revision_id,
            json_extract(payload_json,'$.deleted') IS 1,group_id,json_extract(payload_json,'$.title')
            FROM sync_outbox WHERE (resource_type='conversation' AND resource_id=?1)
            OR (resource_type IN ('message','ai_call') AND scope_id=?1) ORDER BY rowid")?;
        let mut cursor = stmt.query([cid])?;
        let mut pending = Vec::new();
        let mut lines = vec!["本機已刪除，沒有可複製的對話。".to_string()];
        let mut keys = HashSet::new();
        let mut same = true;
        let mut last_chat_deleted = false;
        let mut groups = HashSet::new();
        let label = |kind: &str| match kind {
            "conversation" => "對話",
            "message" => "訊息",
            _ => "AI 用量",
        };
        while let Some(r) = cursor.next()? {
            let kind: String = r.get(1)?;
            let id: String = r.get(2)?;
            let scope: String = r.get(3)?;
            let base: Option<String> = r.get(4)?;
            let rev: String = r.get(5)?;
            let deleted: bool = r.get(6)?;
            let gid: Option<String> = r.get(7)?;
            let title: Option<String> = r.get(8)?;
            if kind == "conversation" {
                if scope != op.scope_id {
                    return Err(blocked(tx, op)?);
                }
                last_chat_deleted = deleted;
            }
            if let Some(g) = &gid {
                if groups.insert(g.clone())
                    && tx
                        .prepare(
                            "SELECT 1 FROM sync_outbox WHERE group_id=?1
                    AND NOT ((resource_type='conversation' AND resource_id=?2) OR
                    (resource_type IN ('message','ai_call') AND scope_id=?2))",
                        )?
                        .exists(params![g, cid])?
                {
                    return Err(blocked(tx, op)?);
                }
            }
            same &= deleted && gid.is_some();
            lines.push(format!(
                "{}{} {} {} · 基準 {} · 版本 {}",
                if deleted { "刪除" } else { "變更" },
                label(&kind),
                title.unwrap_or_default(),
                id,
                base.as_deref().unwrap_or("新增"),
                rev
            ));
            keys.insert((kind, id, base));
            pending.push(r.get::<_, String>(0)?);
        }
        if !pending.is_empty() && !last_chat_deleted {
            return Err(blocked(tx, op)?);
        }
        same &= groups.len() == 1
            && pending.len() == remote.len()
            && remote.iter().all(|o| {
                keys.remove(&(
                    o.resource_type.clone(),
                    o.resource_id.clone(),
                    o.base_revision_id.clone(),
                ))
            });
        matched.extend(remote.iter().map(|o| o.op_id.clone()));
        if same {
            automatic.extend(pending);
        } else {
            let cloud = remote
                .iter()
                .map(|o| {
                    format!(
                        "刪除{} {} · 基準 {}",
                        label(&o.resource_type),
                        o.resource_id,
                        o.base_revision_id.as_deref().unwrap_or_default()
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            rows.push(json!({"conversation":true,"deletion":true,"missingChat":true,"workspace_id":op.scope_id,
                "id":cid,"path":format!("已刪除的對話 {cid} · 結清 {} 筆待上傳紀錄",pending.len()),
                "body":lines.join("\n"),"remoteBody":cloud,"remoteRevision":op.new_revision_id,"outbox":pending}));
        }
    }
    Ok((matched, automatic))
}

pub(super) fn settle(tx: &Transaction<'_>, ids: &[String]) -> Result<(), Error> {
    for id in ids {
        if tx.execute("DELETE FROM sync_outbox WHERE op_id=?1", [id])? != 1 {
            return Err(Error::Conflict);
        }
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
        let revision =
            crate::local_db::conversation_revision(tx, cid).map_err(|_| Error::Invalid)?;
        let single_delete = whole
            && op.scope_id == workspace
            && op.base_revision_id.is_some()
            && ops
                .iter()
                .filter(|o| o.resource_type == "conversation" && &o.resource_id == cid)
                .count()
                == 1;
        let different = single_delete && op.base_revision_id.as_ref() != Some(&revision);
        if count == 0 && !pending && !different {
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
        rows.push(json!({"pendingChat":pending,"chatRevision":revision,"deleteBase":if single_delete {op.base_revision_id.clone()} else {None},"differentBase":different,"conversation":true,"deletion":true,"archiveOnly":archive,"workspace_id":workspace,"id":cid,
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
    if row["missingChat"] == true {
        if choice == Choice::Both {
            return Err(Error::Conflict);
        }
        if choice == Choice::Local {
            tx.execute("INSERT INTO local_meta(key,value) VALUES(?1,?2)",params![format!("sync_conflict:{token}:deleted:{cid}"),json!({"local":row,"remoteBody":row["remoteBody"],"remoteRevision":row["remoteRevision"]}).to_string()])?;
        }
        let ids: Vec<String> =
            serde_json::from_value(row["outbox"].clone()).map_err(|_| Error::Invalid)?;
        return settle(tx, &ids);
    }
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
