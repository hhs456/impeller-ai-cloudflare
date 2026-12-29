//! Stage independent edits. Never split grouped mutations or merge message histories.
use super::*;
use rusqlite::Transaction;
#[path = "deletions.rs"]
pub(super) mod deletions;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Choice {
    Local,
    Remote,
    Both,
}

pub(super) struct Edits {
    pub(super) matched: HashSet<String>,
    originals: Vec<Value>,
    token: String,
}
impl Edits {
    pub(super) fn prepare(
        tx: &Transaction<'_>,
        ops: &[Operation],
        devices: &HashMap<String, std::sync::Arc<str>>,
        head: Option<&str>,
        choice: Option<(&str, &[Choice])>,
    ) -> Result<Self, Error> {
        let mut originals = Vec::new();
        let mut ids = HashSet::new();
        for op in ops.iter().filter(|op| op.resource_type == "note") {
            let id = &op.resource_id;
            if !ids.insert(id) {
                continue;
            }
            let first: Option<Option<String>> = tx
                .query_row(
                    "SELECT base_revision_id FROM sync_outbox
                 WHERE resource_type='note' AND resource_id=?1 ORDER BY rowid LIMIT 1",
                    [id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(base) = first else { continue };
            let grouped = "SELECT 1 FROM sync_outbox
                WHERE resource_type='note' AND resource_id=?1 AND group_id IS NOT NULL";
            if base.is_none() || base != op.base_revision_id || tx.prepare(grouped)?.exists([id])? {
                return Err(blocked(tx, op)?);
            }
            let source:String=tx.query_row("SELECT workspace_id FROM notes WHERE id=?1",[id],|r|r.get(0))
                .optional()?.ok_or(blocked(tx,op)?)?;
            let mut current_scope = source.as_str();
            let mut row = tx.query_row(
                "SELECT path,title,body,version,revision_id,updated_at FROM notes WHERE id=?1 AND workspace_id=?2",
                params![id,source], |r| Ok(json!({
                    "id":id, "workspace_id":source, "path":r.get::<_,String>(0)?,
                    "title":r.get::<_,String>(1)?, "body":r.get::<_,String>(2)?,
                    "version":r.get::<_,i64>(3)?, "revision":r.get::<_,String>(4)?, "updated":r.get::<_,String>(5)?
                })),
            ).optional()?.ok_or_else(||Error::Blocked(format!("筆記 {id} 在本機已刪除或移動，請先核對工作區與雲端變更。")))?;
            for change in ops
                .iter()
                .filter(|o| o.resource_type == "note" && o.resource_id == *id)
            {
                if change.scope_id != current_scope && !row["moveTarget"].is_string()
                    && change.group_id.as_deref().is_some_and(|g|g.starts_with("group_")) {
                    let op = change;
                    current_scope = &op.scope_id;
                    let Change::Upsert(v)=&change.change else{return Err(blocked(tx,op)?)};
                    if v["path"] != row["path"] || v["workspaceId"]!=op.scope_id ||
                        ops.iter().any(|o| o.group_id==op.group_id && o.op_id!=op.op_id &&
                            !(o.resource_type=="conversation" && matches!(&o.change,Change::Upsert(c) if c["noteId"]==*id))) {
                        return Err(blocked(tx,op)?);
                    }
                    row["moveTarget"]=json!(op.scope_id);
                    row["moveName"]=tx.query_row("SELECT name FROM workspaces WHERE id=?1",[&op.scope_id],|r|r.get::<_,String>(0))
                        .optional()?.map_or_else(||json!(op.scope_id),|name|json!(name));
                    row["anchor"]=json!(tx.query_row("SELECT title FROM conversations WHERE note_id=?1",[id],|r|r.get::<_,String>(0)).optional()?);
                } else if change.group_id.is_some()
                    || !matches!(&change.change,Change::Upsert(v) if v["path"]==row["path"] && v["workspaceId"]==current_scope)
                {
                    return Err(blocked(tx, change)?);
                }
                if let Change::Upsert(v) = &change.change {
                    row["remoteBody"] = v["body"].clone();
                    row["remoteVersion"] = v["version"].clone();
                    row["remoteRevision"] = json!(change.new_revision_id);
                }
            }
            originals.push(row);
        }
        review_metadata(tx, ops, &mut originals)?;
        let (matched, automatic) = deletions::absent_chats(tx, ops, &mut originals)?;
        review_conversations(tx, ops, &mut originals, &matched)?;
        deletions::review(tx, ops, &mut originals)?;
        for row in &mut originals {
            if row["metadata"] != "ai_preferences" {
                let scope = row["workspace_id"].as_str().ok_or(Error::Invalid)?;
                let name: String =
                    tx.query_row("SELECT name FROM workspaces WHERE id=?1", [scope], |r| {
                        r.get(0)
                    })?;
                row["workspaceName"] = json!(name);
            }
            if let Some(device) = row["remoteRevision"]
                .as_str()
                .and_then(|id| devices.get(id))
            {
                row["device"] = json!(device.chars().take(120).collect::<String>());
            }
        }
        let mut hash = Sha256::new();
        hash.update(head.unwrap_or_default());
        serde_json::to_writer(&mut hash, ops).map_err(|_| Error::Invalid)?;
        serde_json::to_writer(&mut hash, &originals).map_err(|_| Error::Invalid)?;
        let token = format!("{:x}", hash.finalize());
        if !originals.is_empty() && choice.map(|x| x.0) != Some(token.as_str()) {
            return Err(Error::NoteConflict(token, originals));
        }
        if choice.is_some_and(|(_, c)| c.len() != originals.len() || originals.is_empty()) {
            return Err(Error::Conflict);
        }
        for (row, decision) in originals.iter().zip(choice.map_or(&[][..], |(_, c)| c)) {
            if row["moveTarget"].is_string() && *decision == Choice::Both { return Err(Error::Conflict); }
            if row["deletion"] == true {
                deletions::resolve(tx, row, *decision, &token)?;
                // resolve() has already copied the chat for Local or returned an error.
                // Only align an otherwise clean parent, never discard pending changes here.
                if row["differentBase"] == true && row["pendingChat"] == false {
                    let id=row["id"].as_str().ok_or(Error::Invalid)?;
                    let base=row["deleteBase"].as_str().ok_or(Error::Invalid)?;
                    let revision=row["chatRevision"].as_str().ok_or(Error::Invalid)?;
                    if tx.execute("UPDATE conversations SET revision_id=?2 WHERE id=?1 AND revision_id=?3
                        AND NOT EXISTS(SELECT 1 FROM sync_outbox WHERE (resource_type='conversation' AND resource_id=?1)
                        OR (resource_type IN ('message','ai_call') AND scope_id=?1))",params![id,base,revision])?!=1 {
                        return Err(Error::Conflict);
                    }
                } else if row["pendingChat"] == true {
                    deletions::stage_chat(tx, row)?;
                }
                continue;
            }
            let id = row["id"].as_str().ok_or(Error::Invalid)?;
            if row["metadata"].is_string() {
                stage_metadata(tx, row)?;
                continue;
            }
            if row["conversation"] == true {
                tx.execute("UPDATE conversations SET revision_id=(SELECT base_revision_id FROM sync_outbox WHERE resource_type='conversation' AND resource_id=?1 ORDER BY rowid LIMIT 1) WHERE id=?1",[id])?;
                tx.execute(
                    "DELETE FROM sync_outbox WHERE resource_type='conversation' AND resource_id=?1",
                    [id],
                )?;
                continue;
            }
            tx.execute("UPDATE notes SET revision_id=(SELECT base_revision_id FROM sync_outbox WHERE resource_type='note' AND resource_id=?1 ORDER BY rowid LIMIT 1) WHERE id=?1",[id])?;
            tx.execute(
                "DELETE FROM sync_outbox WHERE resource_type='note' AND resource_id=?1",
                [id],
            )?;
        }
        deletions::settle(tx, &automatic)?;
        Ok(Self { originals, token, matched })
    }

    pub(super) fn finish(self, tx: &Transaction<'_>, choices: &[Choice]) -> Result<(), Error> {
        for (mut row, choice) in self.originals.into_iter().zip(choices) {
            if row["deletion"] == true {
                continue;
            }
            let id = row["id"].as_str().ok_or(Error::Invalid)?.to_owned();
            if row["metadata"].is_string() {
                finish_metadata(tx, &row, *choice, &self.token)?;
                continue;
            }
            if row["conversation"] == true {
                finish_conversation(tx, &row, *choice, &self.token)?;
                continue;
            }
            let (body, mut version, mut base): (String, i64, String) = tx.query_row(
                "SELECT body,version,revision_id FROM notes WHERE id=?1",
                [&id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            if row["remoteRevision"] != base || row["remoteBody"] != body {
                return Err(Error::Conflict);
            }
            for key in ["remoteRevision", "remoteBody"] {
                row.as_object_mut().unwrap().remove(key);
            }
            // Private, never projected into a bundle. Retain both bodies atomically with the decision.
            tx.execute(
                "INSERT INTO local_meta(key,value) VALUES(?1,?2)",
                params![
                    format!("sync_conflict:{}:{}", self.token, id),
                    json!({"local":row,"remoteBody":body,"remoteRevision":base}).to_string()
                ],
            )?;
            for key in ["remoteVersion", "updated", "device", "workspaceName"] {
                row.as_object_mut().unwrap().remove(key);
            }
            if *choice == Choice::Both {
                copy_note(tx, &row, row["body"].as_str().ok_or(Error::Invalid)?)?;
            }
            if *choice == Choice::Local {
                if let Some(target)=row["moveTarget"].as_str() {
                    let args=json!({"targetWorkspaceId":row["workspace_id"],"mode":"move","noteIds":[id],
                        "notePaths":[row["path"]],"expectedVersions":[version],"expectedConflicts":[]});
                    let plan=crate::local_db::agent_transfer_plan(tx,target,&args).map_err(|_|Error::Conflict)?;
                    if plan["blocked"]!=json!([]) || plan["conflicts"]!=json!([]) {return Err(Error::Conflict);}
                    if let Some(cid)=plan["notes"][0]["anchor"]["id"].as_str(){
                        super::apply::check_chat_move(tx,cid,&id,row["workspace_id"].as_str().ok_or(Error::Invalid)?)?;
                    }
                    crate::local_db::apply_transfer(tx,target,&args,&plan).map_err(|_|Error::Conflict)?;
                    (version,base)=tx.query_row("SELECT version,revision_id FROM notes WHERE id=?1 AND workspace_id=?2",
                        params![id,row["workspace_id"].as_str()],|r|Ok((r.get(0)?,r.get(1)?)))?;
                    for key in ["moveTarget","moveName","anchor"] {row.as_object_mut().unwrap().remove(key);}
                }
                let rev = new_id("rev");
                let next = version
                    .max(row["version"].as_i64().ok_or(Error::Invalid)?)
                    .checked_add(1)
                    .ok_or(Error::Limit)?;
                row["version"] = json!(next);
                row.as_object_mut().unwrap().remove("revision");
                let scope = row["workspace_id"].as_str().ok_or(Error::Invalid)?;
                crate::local_db::wiki::validate_sync_note(tx, scope, &row, false).map_err(
                    |(_, v)| {
                        Error::Blocked(v["error"].as_str().unwrap_or("Wiki 相依資料衝突").into())
                    },
                )?;
                tx.execute(
                    "UPDATE notes SET body=?1,version=?2,revision_id=?3 WHERE id=?4",
                    params![row["body"].as_str().ok_or(Error::Invalid)?, next, rev, id],
                )?;
                crate::local_db::sync_outbox::record_operation(
                    tx,
                    "note",
                    &id,
                    scope,
                    Some(&base),
                    &rev,
                    &row,
                    None,
                )
                .map_err(|_| Error::Invalid)?;
            }
        }
        Ok(())
    }
}

#[path = "metadata.rs"]
mod metadata;
use metadata::{finish_metadata, review_metadata, stage_metadata};

fn review_conversations(
    tx: &Transaction<'_>,
    ops: &[Operation],
    rows: &mut Vec<Value>,
    matched: &HashSet<String>,
) -> Result<(), Error> {
    let mut seen = HashSet::new();
    for op in ops
        .iter()
        .filter(|o| matches!(o.resource_type.as_str(), "conversation" | "message"))
    {
        if matched.contains(&op.op_id) { continue; }
        let cid = if op.resource_type == "conversation" {
            &op.resource_id
        } else {
            &op.scope_id
        };
        if !seen.insert(cid) {
            continue;
        }
        let dirty=tx.prepare("SELECT 1 FROM sync_outbox WHERE (resource_type='conversation' AND resource_id=?1) OR (resource_type='message' AND scope_id=?1)")?.exists([cid])?;
        if !dirty {
            continue;
        }
        let changes: Vec<_> = ops
            .iter()
            .filter(|o| {
                (o.resource_type == "conversation" && &o.resource_id == cid)
                    || (matches!(o.resource_type.as_str(), "message" | "ai_call")
                        && &o.scope_id == cid)
            })
            .collect();
        let unsafe_local=tx.prepare("SELECT 1 FROM sync_outbox WHERE (resource_type='conversation' AND resource_id=?1 AND group_id IS NOT NULL) OR (resource_type IN ('message','ai_call') AND scope_id=?1)")?.exists([cid])?;
        let local = crate::local_db::conversation_by_id(tx, cid).map_err(|_| Error::Invalid)?;
        let mut messages=tx.prepare("SELECT role,content FROM messages WHERE conversation_id=?1 AND is_control=0 ORDER BY created_at,id")?;
        let history = messages
            .query_map([cid], |r| {
                Ok(format!(
                    "{}：{}",
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?
            .join("\n");
        if local.is_some() && !unsafe_local && changes.iter().any(|o|
            o.resource_type == "conversation" && matches!(o.change, Change::Tombstone))
        {
            // The deletion preview owns this choice, including empty conversations.
            continue;
        }
        if unsafe_local
            || local.is_none()
            || changes.iter().any(|o| {
                o.resource_type != "conversation"
                    || o.group_id.is_some()
                    || !matches!(o.change, Change::Upsert(_))
            })
        {
            let incoming = changes
                .iter()
                .map(|o| match &o.change {
                    Change::Upsert(v) if o.resource_type == "message" => {
                        format!("{}：{}", v["role"], v["content"])
                    }
                    Change::Upsert(v) => format!("{} {}", o.resource_type, v["title"]),
                    _ => format!("刪除 {} {}", o.resource_type, o.resource_id),
                })
                .collect::<Vec<_>>()
                .join("\n");
            return Err(Error::Blocked(format!(
                "對話 {cid} 包含訊息、用量或刪除相依，無法安全整組替換。請保留兩端備份並核對對話分支。\n本機對話\n{history}\n雲端變更（非完整歷史）\n{incoming}"
            )));
        }
        let local = local.ok_or(Error::Invalid)?;
        let base:Option<String>=tx.query_row("SELECT base_revision_id FROM sync_outbox WHERE resource_type='conversation' AND resource_id=?1 ORDER BY rowid LIMIT 1",[cid],|r|r.get(0))?;
        if base.is_none() || base != op.base_revision_id {
            return Err(blocked(tx, op)?);
        }
        let last = changes.last().ok_or(Error::Invalid)?;
        let Change::Upsert(remote) = &last.change else {
            return Err(Error::Invalid);
        };
        if changes.iter().any(|o|!matches!(&o.change,Change::Upsert(v) if v["noteId"]==local["note_id"] && v["workspaceId"]==local["workspace_id"])){return Err(blocked(tx,op)?)}
        let Change::Upsert(current) =
            project("conversation", cid, &op.scope_id, &local.to_string())?
        else {
            return Err(Error::Invalid);
        };
        let render = |v: &Value| {
            format!(
                "{}\n\n{}",
                serde_json::to_string_pretty(v).unwrap_or_default(),
                history
            )
        };
        rows.push(json!({"conversation":true,"workspace_id":op.scope_id,"id":cid,"path":format!("對話設定 · {}",local["title"]),
            "body":render(&current),"remoteBody":render(remote),"updated":local["updated_at"],
            "remoteRevision":last.new_revision_id,"revision":crate::local_db::conversation_revision(tx,cid).map_err(|_|Error::Invalid)?,"original":local}));
    }
    Ok(())
}

fn finish_conversation(
    tx: &Transaction<'_>,
    row: &Value,
    choice: Choice,
    token: &str,
) -> Result<(), Error> {
    let id = row["id"].as_str().ok_or(Error::Invalid)?;
    let scope = row["original"]["workspace_id"]
        .as_str()
        .ok_or(Error::Invalid)?;
    let base = crate::local_db::conversation_revision(tx, id).map_err(|_| Error::Invalid)?;
    if row["remoteRevision"] != base || choice == Choice::Both {
        return Err(Error::Conflict);
    }
    tx.execute(
        "INSERT INTO local_meta(key,value) VALUES(?1,?2)",
        params![
            format!("sync_conflict:{token}:{id}"),
            json!({"local":row,"remoteBody":row["remoteBody"],"remoteRevision":base}).to_string()
        ],
    )?;
    if choice == Choice::Local {
        let rev = new_id("rev");
        let change = project("conversation", id, scope, &row["original"].to_string())?;
        super::apply::write(
            tx,
            &Operation {
                resource_id: id.into(),
                resource_type: "conversation".into(),
                scope_id: scope.into(),
                op_id: new_id("op"),
                base_revision_id: Some(base.clone()),
                note_history: None,
                new_revision_id: rev.clone(),
                group_id: None,
                change,
            },
        )?;
        crate::local_db::sync_outbox::record_operation(
            tx,
            "conversation",
            id,
            scope,
            Some(&base),
            &rev,
            &row["original"],
            None,
        )
        .map_err(|_| Error::Invalid)?;
    }
    Ok(())
}

pub(super) fn blocked(tx: &Transaction<'_>, op: &Operation) -> Result<Error, Error> {
    let id = &op.resource_id;
    let kind = op.resource_type.as_str();
    let reason = if matches!(op.change, Change::Tombstone | Change::TagTombstone { .. }) {
        "雲端要求刪除，但本機版本不同或仍有關聯。請先檢查子項目、對話和引用。"
    } else if kind == "ai_preferences" {
        "本機設定屬於尚未同步的群組，無法單獨替換。請保留完整匯入資料與兩端備份。"
    } else if kind == "ai_call" {
        "同一筆 AI 用量的版本不同。為避免重複計費統計或遺失關聯，本次下載已取消。"
    } else if op.group_id.is_some() {
        "群組變更無法拆開。請先檢查相關移動、重新命名或對話變更。"
    } else if kind == "note" {
        "筆記基準、路徑或 Wiki 關聯不一致。請核對兩端筆記路徑、別名與引用。"
    } else {
        "版本或相依資料不同。請先核對兩端變更並保留備份。"
    };
    let name = match kind {
        "note" => tx
            .query_row("SELECT path FROM notes WHERE id=?1", [id], |r| {
                r.get::<_, String>(0)
            })
            .optional()?,
        "conversation" | "message" => tx
            .query_row(
                "SELECT title FROM conversations WHERE id=?1",
                [if kind == "message" { &op.scope_id } else { id }],
                |r| r.get(0),
            )
            .optional()?,
        "workspace" => tx
            .query_row("SELECT name FROM workspaces WHERE id=?1", [id], |r| {
                r.get(0)
            })
            .optional()?,
        "tag" => tx
            .query_row("SELECT name FROM tag_pages WHERE id=?1", [id], |r| r.get(0))
            .optional()?,
        _ => None,
    };
    let label = match kind {
        "workspace" => "工作區",
        "note" => "筆記",
        "tag" => "標籤",
        "conversation" => "對話",
        "message" => "訊息",
        "ai_call" => "用量紀錄",
        "ai_preferences" => "AI 設定",
        _ => "資料",
    };
    let mut detail = String::new();
    if kind == "message" {
        if let Some(text)=tx.query_row("SELECT (CASE role WHEN 'user' THEN '你' ELSE 'AI' END)||' · '||created_at||' · '||substr(content,1,240) FROM messages WHERE id=?1",[id],|r|r.get::<_,String>(0)).optional()? {
            detail.push_str(&format!("\n本機訊息：{text}"));
        }
    }
    if let Change::Upsert(data) = &op.change {
        if let Some(path) = data["path"].as_str().or(data["name"].as_str()) {
            detail.push_str(&format!("\n雲端名稱或路徑：{path}"));
        }
    }
    if matches!(op.change, Change::Tombstone) {
        let query = match kind {
            "note" => Some("SELECT title FROM conversations WHERE note_id=?1"),
            "workspace" => Some(
                "SELECT path FROM notes WHERE workspace_id=?1 UNION ALL SELECT title FROM conversations WHERE workspace_id=?1 UNION ALL SELECT name FROM tag_pages WHERE workspace_id=?1 AND status!='deleted'",
            ),
            "conversation" => Some(
                "SELECT id FROM messages WHERE conversation_id=?1 UNION ALL SELECT id FROM ai_calls WHERE conversation_id=?1",
            ),
            "message" => Some(
                "SELECT 'AI 回覆 · '||created_at||' · '||substr(content,1,160) FROM messages WHERE reply_to_message_id=?1 UNION ALL SELECT 'AI 用量 · '||model||' · '||created_at FROM ai_calls WHERE message_id=?1",
            ),
            _ => None,
        };
        if let Some(sql) = query {
            for item in tx
                .prepare(sql)?
                .query_map([id], |r| r.get::<_, String>(0))?
                .take(20)
            {
                detail.push_str(&format!("\n關聯項目：{}", item?));
            }
        }
    }
    Ok(Error::Blocked(format!(
        "{label} {}（{id}）\n{reason}{detail}",
        name.unwrap_or_default()
    )))
}

fn copy_note(tx: &Transaction<'_>, row: &Value, body: &str) -> Result<String, Error> {
    let scope = row["workspace_id"].as_str().ok_or(Error::Invalid)?;
    let path = row["path"].as_str().ok_or(Error::Invalid)?;
    let stem = path
        .get(..path.len().saturating_sub(3))
        .ok_or(Error::Invalid)?;
    let (folder, base) = stem.split_at(stem.rfind('/').map_or(0, |i| i + 1));
    for n in 1..=10000 {
        let suffix = if n == 1 {
            String::new()
        } else {
            format!(" {n}")
        };
        let name = format!(
            "{folder}{}（本機副本）{suffix}.md",
            base.chars().take(80).collect::<String>()
        );
        if tx
            .prepare("SELECT 1 FROM notes WHERE workspace_id=?1 AND path=?2")?
            .exists(params![scope, name])?
        {
            continue;
        }
        crate::local_db::normalize_note_path(&name).map_err(|_| Error::Invalid)?;
        // Validate aliases against an empty body at the new path, inside the same transaction.
        let inserted = crate::local_db::insert_note(tx, scope, &name, body, None)
            .map_err(|_| Error::Conflict)?;
        crate::local_db::wiki::validate_sync_note(tx, scope, &inserted["note"], true).map_err(
            |(_, v)| Error::Blocked(v["error"].as_str().unwrap_or("副本的 Wiki 別名衝突").into()),
        )?;
        return Ok(name);
    }
    Err(Error::Limit)
}

#[tauri::command]
pub(crate) fn sync_history(
    store: tauri::State<'_, crate::local_db::LocalStore>,
    offset: u32,
    copy: Option<String>,
    remote: bool,
) -> Result<Value, String> {
    let _gate = crate::restore_gate::GATE
        .operation()
        .map_err(str::to_owned)?;
    let mut db = store.connection.lock().map_err(|_| "資料庫忙碌")?;
    let tx = db.transaction().map_err(|_| "無法讀取紀錄")?;
    let entry=tx.query_row("SELECT key,value FROM local_meta WHERE key GLOB 'sync_conflict:*' ORDER BY rowid DESC LIMIT 1 OFFSET ?1",[offset],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional().map_err(|_|"無法讀取紀錄")?;
    let Some((key, data)) = entry else {
        return Ok(Value::Null);
    };
    let mut value: Value = serde_json::from_str(&data).map_err(|_| "紀錄格式錯誤")?;
    if let Some(expected) = copy {
        if expected != key {
            return Err("紀錄已改變，請重新檢視".into());
        }
        let local = &value["local"];
        if local["conversation"] == true || local["metadata"].is_string() {
            return Err("此紀錄僅供查閱".into());
        }
        let body = if remote {
            &value["remoteBody"]
        } else {
            &local["body"]
        };
        let path = copy_note(&tx, local, body.as_str().ok_or("缺少內容")?)
            .map_err(|_| "無法建立副本，請檢查工作區及 Wiki 別名")?;
        tx.commit().map_err(|_| "儲存失敗")?;
        return Ok(json!(path));
    }
    value["key"] = json!(key);
    Ok(value)
}
