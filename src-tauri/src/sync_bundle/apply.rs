use super::*;
use crate::local_db::{tags::invalidate_tag_page_index, wiki::validate_wiki_change};
use rusqlite::{Transaction, types::Value as Sql};

// Only these columns can cross devices. Keys and SQL identifiers never come from the wire.
fn columns(kind: &str) -> Result<(&'static str, &'static str), Error> {
    Ok(match kind {
        "workspace" => ("workspaces", "name description"),
        "note" => ("notes", "workspace_id path title body version"),
        "tag" => (
            "tag_pages",
            "workspace_id name description_md version status merged_into",
        ),
        "conversation" => (
            "conversations",
            "workspace_id note_id title subtitle model notes_enabled web_enabled source_workspace_ids created_at updated_at",
        ),
        "ai_preferences" => (
            "ai_preferences",
            "default_model notes_enabled web_enabled temperature max_tokens max_tool_calls system_instructions",
        ),
        "message" => (
            "messages",
            "conversation_id role content sources proposal_json tool_events_json timeline_json reasoning reply_to_message_id selected_reply_id created_at",
        ),
        "ai_call" => (
            "ai_calls",
            "conversation_id message_id call_type provider model input_tokens output_tokens cached_tokens cost_usd input_price_per_million output_price_per_million usage_status cost_source created_at",
        ),
        _ => return Err(Error::Unsupported),
    })
}

fn wire_key(column: &str) -> String {
    let mut words = column.trim_end_matches("_json").split('_');
    let mut name = words.next().unwrap().to_owned();
    for word in words {
        name.push_str(&word[..1].to_ascii_uppercase());
        name.push_str(&word[1..]);
    }
    name
}

fn sql(v: &Value) -> Result<Sql, Error> {
    Ok(match v {
        Value::Null => Sql::Null,
        Value::Bool(b) => Sql::Integer(i64::from(*b)),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Sql::Integer(i)
            } else {
                Sql::Real(n.as_f64().ok_or(Error::Invalid)?)
            }
        }
        Value::String(s) => Sql::Text(s.clone()),
        _ => Sql::Text(v.to_string()),
    })
}

pub(super) fn write(tx: &Transaction<'_>, op: &Operation) -> Result<(), Error> {
    write_checked(tx,op,false,None)
}

pub(super) fn write_checked(tx:&Transaction<'_>,op:&Operation,batch:bool,neighbors:Option<(Option<&Operation>,Option<&Operation>)>)->Result<(),Error>{
    let Some(h) = &op.note_history else {
        return write_resource(tx, op,batch,neighbors);
    };
    let base = op.base_revision_id.as_deref().ok_or(Error::Invalid)?;
    if op.resource_type != "note" || h.version < 1 || h.workspace_id.trim().is_empty()
        || h.recorded_at.len() != 24 || base.is_empty()
        || !tx.query_row("SELECT julianday(?1) IS NOT NULL", [&h.recorded_at], |r| r.get::<_, bool>(0))?
    {
        return Err(Error::Invalid);
    }
    super::validate_snapshot_path(&h.path).map_err(|_| Error::Invalid)?;
    let action = match op.change {
        Change::Tombstone => "delete",
        Change::Upsert(_) => "update",
        _ => return Err(Error::Invalid),
    };
    let before: i64 = tx.query_row("SELECT coalesce(max(id),0) FROM note_history", [], |r| r.get(0))?;
    write_resource(tx, op,batch,neighbors)?;
    // Keep a divergent local preimage during conflict resolution.
    let matched = tx.execute(
        "UPDATE note_history SET recorded_at=?1 WHERE note_id=?2 AND action=?3 AND workspace_id=?4
         AND path=?5 AND title=?6 AND body=?7 AND version=?8 AND revision_id=?9 AND id>?10",
        params![h.recorded_at, op.resource_id, action, h.workspace_id, h.path, h.title,
                h.body, h.version, base, before],
    )?;
    if matched == 0 {
        tx.execute(
            "INSERT INTO note_history(recorded_at,note_id,action,workspace_id,path,title,body,version,revision_id)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![h.recorded_at, op.resource_id, action, h.workspace_id, h.path, h.title,
                    h.body, h.version, base],
        )?;
    }
    if let Some(saved)=&h.saved_at {
        if !tx.query_row("SELECT julianday(?) IS NOT NULL",[saved],|r|r.get::<_,bool>(0))?{return Err(Error::Invalid)}
        tx.execute("INSERT INTO history_meta(entry,saved) SELECT id,? FROM note_history WHERE id>? AND revision_id=? AND note_id=?
           ON CONFLICT(entry) DO UPDATE SET saved=excluded.saved",params![saved,before,base,op.resource_id])?;
    }
    if matched==1 {
        let body=match &op.change{Change::Upsert(data)=>data["body"].as_str().ok_or(Error::Invalid)?,_=>""};
        crate::local_db::history::saved(tx,&op.resource_id,base,body,h.restored==Some(1))?;
    }
    Ok(())
}

fn write_resource(tx: &Transaction<'_>, op: &Operation,batch:bool,neighbors:Option<(Option<&Operation>,Option<&Operation>)>) -> Result<(), Error> {
    let kind = op.resource_type.as_str();
    if kind=="folder_event" {
        let Change::Upsert(data)=&op.change else{return Err(Error::Invalid)};
        if op.resource_id!=op.op_id || op.base_revision_id.is_some() || op.new_revision_id.is_empty(){return Err(Error::Invalid)}
        let change=crate::local_db::folders::parse(data)?;
        return crate::local_db::folders::apply(tx,&op.scope_id,&change)
    }
    if kind=="history_pin" {
        let Change::Upsert(data)=&op.change else{return Err(Error::Invalid)};
        if op.resource_id!=op.op_id || op.base_revision_id.is_some() || op.new_revision_id.is_empty() || op.scope_id.is_empty(){return Err(Error::Invalid)}
        return crate::local_db::history::apply_pin(tx,&op.scope_id,data)
    }
    if kind=="attachment_event" {
        let Change::Upsert(data)=&op.change else{return Err(Error::Invalid)};
        if op.resource_id!=op.op_id || op.base_revision_id.is_some() || op.new_revision_id.is_empty(){return Err(Error::Invalid)}
        return crate::local_db::file_events::apply(tx,&op.scope_id,&op.new_revision_id,data)
    }
    let (table, fields) = columns(kind)?;
    let id = op.resource_id.as_str();
    let scope = op.scope_id.as_str();
    if [id, scope, &op.op_id, &op.new_revision_id]
        .iter()
        .any(|s| s.trim().is_empty())
        || op.base_revision_id.as_ref() == Some(&op.new_revision_id)
    {
        return Err(Error::Invalid);
    }
    let key = if kind == "ai_preferences" { "1" } else { id };
    let scope_expr = match kind {
        "workspace" => "id",
        "message" => "conversation_id",
        "ai_call" => "coalesce(conversation_id,'global')",
        "ai_preferences" => "'global'",
        _ => "workspace_id",
    };
    let existing: Option<(String, String)> = tx
        .query_row(
            &format!("SELECT revision_id,{scope_expr} FROM {table} WHERE id=?1"),
            [key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if existing.as_ref().map(|x| &x.0) != op.base_revision_id.as_ref()
        || tx
            .prepare("SELECT 1 FROM sync_outbox WHERE resource_type=?1 AND resource_id=?2")?
            .exists([kind, id])?
    {
        return Err(Error::Conflict);
    }
    let moved = existing.as_ref().filter(|x| x.1 != scope);
    if let Some((_, source)) = moved {
        let (prev, next) = neighbors.ok_or(Error::Conflict)?;
        let Change::Upsert(data) = &op.change else { return Err(Error::Conflict) };
        if !op.group_id.as_deref().is_some_and(|g| g.starts_with("group_"))
            || data["workspaceId"] != scope { return Err(Error::Conflict); }
        match kind {
            "note" => {
                let (path, anchor): (String, Option<String>) = tx.query_row(
                    "SELECT path,(SELECT id FROM conversations WHERE note_id=notes.id) FROM notes WHERE id=?1",
                    [id], |r| Ok((r.get(0)?,r.get(1)?)))?;
                if data["path"] != path || anchor.is_some_and(|cid| !next.is_some_and(|c|
                    c.resource_type=="conversation" && c.resource_id==cid && c.group_id==op.group_id
                    && c.scope_id==scope && matches!(&c.change,Change::Upsert(v) if v["noteId"]==id))) {
                    return Err(Error::Conflict);
                }
            }
            "conversation" => {
                let n = prev.ok_or(Error::Conflict)?;
                if n.resource_type!="note" || n.group_id!=op.group_id || n.scope_id!=scope
                    || data["noteId"]!=n.resource_id || !tx.prepare(
                    "SELECT 1 FROM conversations c JOIN notes n ON n.id=c.note_id
                     WHERE c.id=?1 AND n.id=?2 AND n.workspace_id=?3 AND n.revision_id=?4")?
                    .exists(params![id,n.resource_id,scope,n.new_revision_id])? {
                    return Err(Error::Conflict);
                }
                check_chat_move(tx,id,&n.resource_id,scope)?;
            }
            _ => return Err(Error::Conflict),
        }
        invalidate_tag_page_index(tx,source).map_err(|_| Error::Invalid)?;
        invalidate_tag_page_index(tx,scope).map_err(|_| Error::Invalid)?;
    }
    if matches!(kind, "conversation" | "message") {
        let cid = if kind == "conversation" { id } else { scope };
        let dirty = "SELECT 1 FROM sync_outbox WHERE (resource_type='message' AND scope_id=?1)
            OR (resource_type='conversation' AND resource_id=?1)";
        if tx.prepare(dirty)?.exists([cid])? {
            return Err(Error::Conflict);
        }
    }
    if matches!(op.change, Change::Tombstone) {
        if existing.is_none()
            || kind == "ai_preferences"
            || (kind == "ai_call" && op.group_id.is_none())
        {
            return Err(Error::Conflict);
        }
        // Never let a cascading delete silently discard another local change.
        let dependents = match kind {
            "workspace" => {
                "SELECT 1 FROM notes WHERE workspace_id=?1 UNION ALL SELECT 1 FROM conversations WHERE workspace_id=?1 UNION ALL SELECT 1 FROM tag_pages WHERE workspace_id=?1 AND status!='deleted'"
            }
            "conversation" => {
                "SELECT 1 FROM messages WHERE conversation_id=?1 UNION ALL SELECT 1 FROM ai_calls WHERE conversation_id=?1"
            }
            "message" => {
                "SELECT 1 FROM messages WHERE reply_to_message_id=?1 UNION ALL SELECT 1 FROM ai_calls WHERE message_id=?1"
            }
            "note" => "SELECT 1 FROM conversations WHERE note_id=?1",
            _ => "SELECT 1 WHERE ?1 IS NULL",
        };
        if tx.prepare(dependents)?.exists([id])? {
            return Err(Error::Conflict);
        }
        if kind == "note" {
            validate_wiki_change(tx, scope, &json!({"id":id}), true)
                .map_err(|_| Error::Conflict)?;
        }
        if kind == "ai_call" {
            tx.execute(
                "INSERT INTO local_meta(key,value) SELECT ?1,payload FROM sync_usage WHERE id=?2",
                params![format!("sync_usage_archive:{}", op.op_id), id],
            )?;
        }
        tx.execute(&format!("DELETE FROM {table} WHERE id=?1"), [key])?;
        return Ok(());
    }
    if kind == "tag" {
        tx.execute("DELETE FROM tag_names WHERE tag_id=?1", [id])?;
        if let Change::TagTombstone { version } = op.change {
            if version<=0 || tx.execute("UPDATE tag_pages SET status='deleted',merged_into=NULL,version=?1,revision_id=?2 WHERE id=?3",params![version,op.new_revision_id,id])?!=1{return Err(Error::Invalid)}
            invalidate_tag_page_index(tx, scope).map_err(|_| Error::Invalid)?;
            return Ok(());
        }
    }
    let Change::Upsert(data) = &op.change else {
        return Err(Error::Invalid);
    };
    let raw = portable_raw(kind, id, scope, data)?;
    if kind=="ai_preferences" {
        if let Some(profile)=data.get("profile") {
            tx.execute("INSERT OR REPLACE INTO local_meta(key,value) VALUES('shared_profile',?)",[profile.to_string()])?;
        }
        if let Some(v)=data.get("fileLimits"){crate::local_db::settings::put_limits(tx,v)?;
            tx.execute("DELETE FROM local_meta WHERE key='storage_intent'",[])?;}
    }
    let mut values = vec![Sql::Text(key.into()), Sql::Text(op.new_revision_id.clone())];
    let mut names = vec!["id", "revision_id"];
    let mut updates = vec!["revision_id=excluded.revision_id".to_string()];
    for col in fields.split_whitespace() {
        let v = &raw[col.trim_end_matches("_json")];
        values.push(sql(v)?);
        names.push(col);
        updates.push(format!("{col}=excluded.{col}"));
    }
    if kind == "note" {
        let mut candidate = data.clone();
        candidate["id"] = json!(id);
        if !batch && existing.is_some() && moved.is_none() {
            crate::local_db::wiki::validate_sync_note(tx, scope, &candidate, false).map_err(
                |(_, v)| Error::Blocked(v["error"].as_str().unwrap_or("Wiki 相依資料衝突").into()),
            )?;
        }
        for name in [
            "note_tag_names",
            "note_tag_index",
            "note_tag_tokens",
            "note_embedding_chunks",
        ] {
            tx.execute(&format!("DELETE FROM {name} WHERE note_id=?1"), [id])?;
        }
        updates.push("embedding_status='pending'".into());
    }
    if matches!(kind, "note" | "workspace" | "tag" | "ai_preferences") {
        updates.push("updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')".into());
    }
    let stmt = format!(
        "INSERT INTO {table}({}) VALUES({}) ON CONFLICT(id) DO UPDATE SET {}",
        names.join(","),
        vec!["?"; names.len()].join(","),
        updates.join(",")
    );
    tx.execute(&stmt, rusqlite::params_from_iter(values))?;
    if kind == "note" && moved.is_some() {
        let mut candidate = data.clone();
        candidate["id"] = json!(id);
        crate::local_db::wiki::validate_sync_note(tx,scope,&candidate,true)
            .map_err(|(_,v)|Error::Blocked(v["error"].as_str().unwrap_or("Wiki 連結衝突").into()))?;
    }
    if kind == "tag" {
        if data["status"] == "active" {
            let aliases = data["aliases"].as_array().ok_or(Error::Invalid)?;
            for (i, label) in std::iter::once(&data["name"]).chain(aliases).enumerate() {
                let label = label.as_str().ok_or(Error::Invalid)?;
                tx.execute("INSERT INTO tag_names(workspace_id,key,tag_id,label,is_primary) VALUES(?1,?2,?3,?4,?5)",params![scope,label.to_lowercase(),id,label,i==0])?;
            }
        }
        invalidate_tag_page_index(tx, scope).map_err(|_| Error::Invalid)?;
    }
    Ok(())
}

pub(super) fn portable_raw(
    kind: &str,
    id: &str,
    scope: &str,
    data: &Value,
) -> Result<Value, Error> {
    let (_, fields) = columns(kind)?;
    let mut raw = json!({"id":id,"workspace_id":scope});
    for col in fields.split_whitespace() {
        let k = wire_key(col);
        let mut v = data[&k].clone();
        if col == "source_workspace_ids" {
            v = json!(v.to_string());
        }
        if matches!(col, "notes_enabled" | "web_enabled") {
            v = json!(i64::from(v.as_bool().ok_or(Error::Invalid)?));
        }
        if kind == "tag" {
            if col == "workspace_id" {
                v = json!(scope)
            }
            if data["status"] == "merged" && matches!(col, "name" | "description_md") {
                v = json!("")
            }
        }
        raw[col.trim_end_matches("_json")] = v.clone();
    }
    if kind == "tag" {
        raw["aliases"] = data["aliases"].clone();
    }
    if kind=="ai_preferences" && data.get("profile").is_some(){raw["profile"]=data["profile"].clone();}
    if kind=="ai_preferences" && data.get("fileLimits").is_some(){raw["fileLimits"]=data["fileLimits"].clone();}
    let Change::Upsert(checked) = project(kind, id, scope, &raw.to_string())? else {
        return Err(Error::Invalid);
    };
    if checked != *data {
        return Err(Error::Invalid);
    }
    Ok(raw)
}

pub(super) fn verify_move(tx:&Transaction<'_>,ops:&[Operation])->Result<(),Error>{
    let scope=&ops.first().ok_or(Error::Invalid)?.scope_id;
    let blocked=|(_,v):(u16,Value)|Error::Blocked(v["error"].as_str().unwrap_or("無法驗證整批移動。").into());
    let snapshot=crate::local_db::wiki::wiki_snapshot(tx,scope).map_err(blocked)?;
    let mut paths=vec![];
    let mut changes=std::collections::HashMap::new();
    for op in ops{
        if op.resource_type=="folder_event" && &op.scope_id==scope {continue}
        let Change::Upsert(data)=&op.change else{return Err(Error::Invalid)};
        let path=data["path"].as_str().ok_or(Error::Invalid)?;
        let old=snapshot["notes"].as_array().ok_or(Error::Invalid)?.iter().find(|r|r["id"]==op.resource_id).ok_or(Error::Conflict)?;
        if op.resource_type!="note" || &op.scope_id!=scope || data["title"]!=old["title"]
            || data["version"].as_i64()!=old["version"].as_i64().and_then(|n|n.checked_add(1))
            || changes.insert(op.resource_id.as_str(),data).is_some(){return Err(Error::Conflict)}
        if old["path"]!=path{
            if old["path"].as_str().and_then(|p|p.rsplit('/').next())!=path.rsplit('/').next(){return Err(Error::Invalid)}
            paths.push((op.resource_id.clone(),path.to_owned()));
        }
    }
    if paths.is_empty(){return Err(Error::Invalid)}
    let expected=crate::local_db::batch_move::project(&snapshot,&paths).map_err(blocked)?;
    for row in expected{
        let data=changes.remove(row["id"].as_str().ok_or(Error::Invalid)?).ok_or(Error::Conflict)?;
        if data["path"]!=row["path"] || data["body"]!=row["body"]{return Err(Error::Conflict)}
    }
    if !changes.is_empty(){return Err(Error::Invalid)}
    Ok(())
}

pub(super) fn check_chat_move(tx:&Transaction<'_>,cid:&str,note:&str,target:&str)->Result<(),Error>{
    if tx.prepare("SELECT 1 FROM native_agent_runs WHERE conversation_id=?1 AND state IN ('processing','waiting')
        UNION ALL SELECT 1 FROM native_agent_approvals WHERE conversation_id=?1 AND status IN ('pending','approved')
        UNION ALL SELECT 1 FROM conversation_note_sources WHERE conversation_id=?1 AND note_id IS NOT ?2
        UNION ALL SELECT 1 FROM conversation_file_sources WHERE conversation_id=?1 AND file_id NOT IN (SELECT file_id FROM shared_files)
        AND file_id NOT IN (SELECT id FROM workspace_files WHERE workspace_id=?3)
        UNION ALL SELECT 1 FROM sync_outbox WHERE scope_id=?1 AND resource_type IN ('message','ai_call')")?
        .exists(params![cid,note,target])? {
        return Err(Error::Blocked("錨定對話有進行中的操作、未同步資料或無法移動的來源。".into()));
    }
    Ok(())
}
