use super::*;

fn target(kind: &str, id: &str) -> Result<(&'static str, String), Error> {
    Ok(match kind {
        "ai_preferences" => ("ai_preferences", "1".into()),
        "workspace" => ("workspaces", id.into()),
        "tag" => ("tag_pages", id.into()),
        _ => return Err(Error::Invalid),
    })
}

pub(super) fn review_metadata(
    tx: &Transaction<'_>,
    ops: &[Operation],
    rows: &mut Vec<Value>,
) -> Result<(), Error> {
    let mut groups: HashMap<_, Vec<_>> = HashMap::new();
    for op in ops {
        if matches!(
            op.resource_type.as_str(),
            "ai_preferences" | "workspace" | "tag"
        ) {
            groups
                .entry((&op.resource_type, &op.resource_id))
                .or_default()
                .push(op);
        }
    }
    // Keep review order stable across preview and confirmation.
    for first in ops {
        let Some(changes) = groups.remove(&(&first.resource_type, &first.resource_id)) else {
            continue;
        };
        let kind = first.resource_type.as_str();
        let id = &first.resource_id;
        let scope = &first.scope_id;
        let ai = kind == "ai_preferences";
        let (table, key) = target(kind, id)?;
        let Some(rev) = tx
            .query_row(
                &format!("SELECT revision_id FROM {table} WHERE id=?1"),
                [key],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten()
        else {
            continue;
        };
        let pending=tx.query_row("SELECT base_revision_id FROM sync_outbox WHERE resource_type=?1 AND resource_id=?2 ORDER BY rowid LIMIT 1",[kind,id],|r|r.get::<_,Option<String>>(0)).optional()?;
        if pending.is_none() && (!ai || first.base_revision_id.as_ref() == Some(&rev)) {
            continue;
        }
        if !ai
            && (first.base_revision_id.is_none()
                || pending.as_ref() != Some(&first.base_revision_id))
        {
            continue;
        }
        if tx.prepare("SELECT 1 FROM sync_outbox WHERE resource_type=?1 AND resource_id=?2 AND group_id IS NOT NULL")?.exists([kind,id])? {continue}
        let mut remote = &Value::Null;
        for op in &changes {
            let Change::Upsert(data) = &op.change else {
                return Err(blocked(tx, op)?);
            };
            if &op.scope_id != scope
                || (!ai && op.group_id.is_some())
                || (kind == "tag" && data["status"] != "active")
            {
                return Err(blocked(tx, op)?);
            }
            super::super::apply::portable_raw(kind, id, scope, data)?;
            remote = data;
        }
        let payload: String = if ai {
            tx.query_row("SELECT json_patch(payload,json_object('profile',json((SELECT value FROM local_meta WHERE key='shared_profile')))) FROM sync_preferences", [], |r| r.get(0))?
        } else {
            tx.query_row("SELECT payload_json FROM sync_outbox WHERE resource_type=?1 AND resource_id=?2 AND scope_id=?3 AND new_revision_id=?4 ORDER BY rowid DESC LIMIT 1",params![kind,id,scope,rev],|r|r.get(0))?
        };
        let Change::Upsert(local) = project(kind, id, scope, &payload)? else {
            return Err(blocked(tx, first)?);
        };
        if kind == "tag" && local["status"] != "active" {
            return Err(blocked(tx, first)?);
        }
        let label = match kind {
            "ai_preferences" => "AI 設定與個人資料".into(),
            "workspace" => format!("工作區 · {}", local["name"]),
            _ => format!("標籤 · {}", local["name"]),
        };
        let pretty = |v: &Value| serde_json::to_string_pretty(v).map_err(|_| Error::Invalid);
        let row = json!({"metadata":kind,"workspace_id":scope,"id":id,"path":label,"body":pretty(&local)?,"remoteBody":pretty(remote)?,
        "revision":rev,"base":first.base_revision_id,"remoteRevision":changes.last().unwrap().new_revision_id});
        if local == *remote {
            stage_metadata(tx, &row)?
        } else {
            rows.push(row)
        }
    }
    Ok(())
}

pub(super) fn stage_metadata(tx: &Transaction<'_>, row: &Value) -> Result<(), Error> {
    let kind = row["metadata"].as_str().ok_or(Error::Invalid)?;
    let id = row["id"].as_str().ok_or(Error::Invalid)?;
    let (table, key) = target(kind, id)?;
    // Replay the entire incoming chain through apply::write, including independent first saves.
    let n = if let Some(base) = row["base"].as_str() {
        tx.execute(
            &format!("UPDATE {table} SET revision_id=?1 WHERE id=?2"),
            params![base, key],
        )?
    } else if kind == "ai_preferences" {
        tx.execute("DELETE FROM ai_preferences WHERE id=1", [])?
    } else {
        return Err(Error::Conflict);
    };
    if n != 1 {
        return Err(Error::Conflict);
    }
    tx.execute(
        "DELETE FROM sync_outbox WHERE resource_type=?1 AND resource_id=?2",
        [kind, id],
    )?;
    Ok(())
}

pub(super) fn finish_metadata(
    tx: &Transaction<'_>,
    row: &Value,
    choice: Choice,
    token: &str,
) -> Result<(), Error> {
    let kind = row["metadata"].as_str().ok_or(Error::Invalid)?;
    let id = row["id"].as_str().ok_or(Error::Invalid)?;
    let scope = row["workspace_id"].as_str().ok_or(Error::Invalid)?;
    let (table, key) = target(kind, id)?;
    let base: String = tx.query_row(
        &format!("SELECT revision_id FROM {table} WHERE id=?1"),
        [key],
        |r| r.get(0),
    )?;
    if choice == Choice::Both || row["remoteRevision"] != base {
        return Err(Error::Conflict);
    }
    tx.execute(
        "INSERT INTO local_meta(key,value) VALUES(?1,?2)",
        params![
            format!("sync_conflict:{token}:{kind}:{id}"),
            json!({"local":row,"remoteBody":row["remoteBody"],"remoteRevision":base}).to_string()
        ],
    )?;
    if choice == Choice::Local {
        let mut data: Value = serde_json::from_str(row["body"].as_str().ok_or(Error::Invalid)?)
            .map_err(|_| Error::Invalid)?;
        if kind == "tag" {
            let version: i64 =
                tx.query_row("SELECT version FROM tag_pages WHERE id=?1", [id], |r| {
                    r.get(0)
                })?;
            data["version"] = json!(
                version
                    .max(data["version"].as_i64().ok_or(Error::Invalid)?)
                    .checked_add(1)
                    .ok_or(Error::Limit)?
            );
        }
        let raw = super::super::apply::portable_raw(kind, id, scope, &data)?;
        let rev = new_id("rev");
        super::super::apply::write(
            tx,
            &Operation {
                resource_type: kind.into(),
                resource_id: id.into(),
                scope_id: scope.into(),
                op_id: new_id("op"),
                base_revision_id: Some(base.clone()),
                note_history: None,
                new_revision_id: rev.clone(),
                group_id: None,
                change: Change::Upsert(data),
            },
        )?;
        crate::local_db::sync_outbox::record_operation(
            tx,
            kind,
            id,
            scope,
            Some(&base),
            &rev,
            &raw,
            None,
        )
        .map_err(|_| Error::Invalid)?;
    }
    Ok(())
}
