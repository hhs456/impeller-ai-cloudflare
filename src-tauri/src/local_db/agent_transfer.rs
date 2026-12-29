use super::*;

pub(super) fn agent_transfer_plan(
    connection: &Connection,
    source_workspace_id: &str,
    input: &Value,
) -> Result<Value, (u16, Value)> {
    transfer_plan_for_run(connection,source_workspace_id,input,None)
}

pub(super) fn transfer_plan_for_run(
    connection: &Connection, source_workspace_id: &str, input: &Value,
    caller: Option<(&str, &str)>,
) -> Result<Value, (u16, Value)> {
    let target_workspace_id = input["targetWorkspaceId"].as_str().unwrap_or("");
    let mode = input["mode"].as_str().unwrap_or("");
    let note_ids = input["noteIds"]
        .as_array()
        .ok_or_else(|| failure_value(400, "移轉筆記清單格式無效。"))?;
    let note_paths = input["notePaths"]
        .as_array()
        .ok_or_else(|| failure_value(400, "移轉路徑清單格式無效。"))?;
    let versions = input["expectedVersions"]
        .as_array()
        .ok_or_else(|| failure_value(400, "移轉版本清單格式無效。"))?;
    let expected_conflicts = input["expectedConflicts"]
        .as_array()
        .ok_or_else(|| failure_value(400, "移轉衝突清單格式無效。"))?;
    if target_workspace_id.is_empty()
        || target_workspace_id == source_workspace_id
        || !matches!(mode, "move" | "copy")
        || note_ids.is_empty()
        || note_ids.len() > 20
        || note_paths.len() != note_ids.len()
        || versions.len() != note_ids.len()
        || note_ids.iter().any(|id| id.as_str().is_none())
        || note_paths.iter().any(|path| path.as_str().is_none())
        || versions.iter().any(|version| version.as_i64().is_none())
    {
        return Err(failure_value(400, "移轉參數無效；沒有移動或複製筆記。"));
    }
    let source = get_workspace(connection, source_workspace_id)?["workspace"].clone();
    let target = get_workspace(connection, target_workspace_id)?["workspace"].clone();
    let source_notes = list_notes(connection, source_workspace_id)?["notes"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let target_notes = list_notes(connection, target_workspace_id)?["notes"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let mut selected = Vec::new();
    let mut conflicts = Vec::new();
    let mut conflict_paths = Vec::new();
    let mut blocked = Vec::new();
    for (index, id) in note_ids.iter().enumerate() {
        let id = id.as_str().unwrap_or_default();
        if note_ids
            .iter()
            .take(index)
            .any(|previous| previous.as_str() == Some(id))
        {
            return Err(failure_value(400, "移轉筆記清單含有重複 ID。"));
        }
        let note =
            note_row(connection, id)?.ok_or_else(|| failure_value(404, "找不到來源筆記。"))?;
        if note.workspace_id != source_workspace_id
            || note.path != note_paths[index].as_str().unwrap_or_default()
            || note.version != versions[index].as_i64().unwrap_or_default()
        {
            return Err(failure_value(409, "來源筆記路徑或版本已變更；請重新預覽。"));
        }
        if let Some(conflict) = target_notes.iter().find(|target_note| {
            target_note["path"]
                .as_str()
                .is_some_and(|path| path.eq_ignore_ascii_case(&note.path))
        }) {
            conflict_paths.push(note.path.clone());
            conflicts.push(format!(
                "{}@{}",
                note.path,
                conflict["version"].as_i64().unwrap_or_default()
            ));
        }
        let anchor = conversation_for_note(connection, id)?;
        if let Some(anchor) = anchor.as_ref() {
            let anchor_workspace = anchor["workspace_id"].as_str().unwrap_or("");
            if anchor_workspace != source_workspace_id {
                blocked.push(format!("{}：錨定對話工作區不一致。", note.path));
            }
            if mode == "move" && !conflict_paths.contains(&note.path) {
                let cid = anchor["id"].as_str().unwrap_or("");
                let own_request = caller.filter(|(chat,_)| *chat == cid).map(|(_,req)| req);
                let pending: bool = connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM native_agent_runs WHERE conversation_id = ?1 AND request_id IS NOT ?2 AND state IN ('processing','waiting'))
                     OR EXISTS(SELECT 1 FROM native_agent_approvals WHERE conversation_id = ?1 AND status IN ('pending','approved'))",
                    params![cid, own_request], |row| row.get(0),
                ).map_err(database_error)?;
                let incompatible: bool = connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM conversation_note_sources WHERE conversation_id=?1 AND note_id IS NOT ?2)
                     OR EXISTS(SELECT 1 FROM conversation_file_sources WHERE conversation_id=?1
                     AND file_id NOT IN (SELECT file_id FROM shared_files)
                     AND file_id NOT IN (SELECT id FROM workspace_files WHERE workspace_id=?3))",
                    params![cid,id,target_workspace_id], |r| r.get(0),
                ).map_err(database_error)?;
                if incompatible {
                    blocked.push(format!("{}：請先移除錨定對話中無法跨區的筆記或非共用檔案來源。",note.path));
                }
                if pending {
                    blocked.push(format!("{}：錨定對話有等待中的 Agent 核准。", note.path));
                }
            }
        }
        selected.push(json!({
            "id": note.id, "revision": note.revision_id, "path": note.path, "title": note.value["title"], "version": note.version,
            "anchor": anchor.map(|conversation| json!({ "id": conversation["id"], "title": conversation["title"] }))
        }));
    }
    conflicts.sort();
    conflict_paths.sort();
    let expected = expected_conflicts
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect::<Vec<_>>();
    // Native listing is source-scoped. An empty hint requests SQLite discovery.
    if expected.len() != expected_conflicts.len() || (!expected.is_empty() && conflicts != expected && conflict_paths != expected) {
        return Err(failure_value(409, "目標路徑衝突已變更；請重新預覽。"));
    }
    let movable = selected
        .iter()
        .filter(|note| !conflict_paths.iter().any(|path| note["path"] == *path))
        .collect::<Vec<_>>();
    let movable_ids = movable
        .iter()
        .filter_map(|note| note["id"].as_str())
        .collect::<std::collections::HashSet<_>>();
    let mut link_impacts = Vec::new();
    let mut impact_keys = std::collections::HashSet::new();
    let mut target_references = std::collections::HashSet::new();
    for note in target_notes.iter().chain(movable.iter().map(|note| *note)) {
        target_references.insert(note["title"].as_str().unwrap_or_default().to_lowercase());
        target_references.insert(transfer_target_without_extension(
            note["path"].as_str().unwrap_or_default(),
        ));
    }
    for note in &movable {
        let source_note = source_notes
            .iter()
            .find(|source_note| source_note["id"] == note["id"]);
        let Some(source_note) = source_note else {
            continue;
        };
        for target in extract_transfer_wiki_links(source_note["body"].as_str().unwrap_or_default())
        {
            let was_resolved = source_notes
                .iter()
                .any(|candidate| transfer_note_matches_target(candidate, &target));
            if was_resolved
                && !target_references.contains(&transfer_target_without_extension(&target))
            {
                let note_path = note["path"].as_str().unwrap_or_default();
                let key = format!("{note_path}:outgoing:{target}:");
                if impact_keys.insert(key) {
                    link_impacts.push(json!({
                        "notePath": note_path,
                        "direction": "outgoing",
                        "target": target
                    }));
                }
            }
        }
    }
    if mode == "move" {
        for source_note in &source_notes {
            if movable_ids.contains(source_note["id"].as_str().unwrap_or_default()) {
                continue;
            }
            for target in
                extract_transfer_wiki_links(source_note["body"].as_str().unwrap_or_default())
            {
                let moved = movable
                    .iter()
                    .find(|note| transfer_note_matches_target(note, &target));
                let Some(moved) = moved else {
                    continue;
                };
                let remains_resolved = source_notes.iter().any(|candidate| {
                    !movable_ids.contains(candidate["id"].as_str().unwrap_or_default())
                        && transfer_note_matches_target(candidate, &target)
                });
                if !remains_resolved {
                    let note_path = moved["path"].as_str().unwrap_or_default();
                    let source_path = source_note["path"].as_str().unwrap_or_default();
                    let key = format!("{note_path}:incoming:{target}:{source_path}");
                    if impact_keys.insert(key) {
                        link_impacts.push(json!({
                            "notePath": note_path,
                            "direction": "incoming",
                            "target": target,
                            "sourcePath": source_path,
                            "sourceTitle": source_note["title"]
                        }));
                    }
                }
            }
        }
    }
    link_impacts.sort_by(|left, right| {
        (
            left["notePath"].as_str().unwrap_or_default(),
            left["direction"].as_str().unwrap_or_default(),
            left["sourcePath"].as_str().unwrap_or_default(),
            left["target"].as_str().unwrap_or_default(),
        )
            .cmp(&(
                right["notePath"].as_str().unwrap_or_default(),
                right["direction"].as_str().unwrap_or_default(),
                right["sourcePath"].as_str().unwrap_or_default(),
                right["target"].as_str().unwrap_or_default(),
            ))
    });
    let link_impact_count = link_impacts.len();
    if link_impact_count > 20 {
        blocked.push("連結影響超過單次確認上限 20 項，請縮小清單並先用 UI 檢視影響。".into());
    }
    link_impacts.truncate(20);
    Ok(json!({
        "source": source,
        "target": target,
        "mode": mode,
        "notes": selected,
        "conflicts": conflict_paths,
        "conflictVersions": conflicts,
        "blocked": blocked,
        "linkImpacts": link_impacts,
        "linkImpactCount": link_impact_count,
        "linkImpactsTruncated": link_impact_count > 20
    }))
}

pub(super) fn execute_agent_transfer(
    connection: &Connection,
    source_workspace_id: &str,
    input: &Value,
    expected_plan: &Value,
    caller: Option<(&str,&str)>,
) -> Result<Value, (u16, Value)> {
    let transaction = connection.unchecked_transaction().map_err(database_error)?;
    let result = apply_transfer_for_run(&transaction, source_workspace_id, input, expected_plan, caller)?;
    transaction.commit().map_err(database_error)?;
    Ok(result)
}

pub(super) fn apply_transfer(
    transaction: &rusqlite::Transaction<'_>, source_workspace_id: &str,
    input: &Value, expected_plan: &Value,
) -> Result<Value, (u16, Value)> {
    apply_transfer_for_run(transaction,source_workspace_id,input,expected_plan,None)
}

fn apply_transfer_for_run(
    transaction: &rusqlite::Transaction<'_>, source_workspace_id: &str,
    input: &Value, expected_plan: &Value, caller: Option<(&str,&str)>,
) -> Result<Value, (u16, Value)> {
    let plan = transfer_plan_for_run(transaction, source_workspace_id, input, caller)?;
    if &plan != expected_plan {
        return Err(failure_value(
            409,
            "移轉清單、衝突或關聯在核准後已變更；沒有執行。",
        ));
    }
    if plan["blocked"]
        .as_array()
        .is_some_and(|blocked| !blocked.is_empty())
    {
        return Err(failure_value(
            409,
            "移轉有尚未解除的錨定／Wiki 限制；沒有執行。",
        ));
    }
    let mode = plan["mode"].as_str().unwrap_or("");
    let target_workspace_id = plan["target"]["id"].as_str().unwrap_or("");
    let conflicts = plan["conflicts"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|value| value.as_str().map(str::to_string))
        .collect::<std::collections::HashSet<_>>();
    let notes = plan["notes"].as_array().cloned().unwrap_or_default();
    let eligible = notes
        .iter()
        .filter(|note| !conflicts.contains(note["path"].as_str().unwrap_or("")))
        .collect::<Vec<_>>();
    let mut changed = Vec::new();
    let group = new_id("group");
    for note in &eligible {
        let note_id = note["id"].as_str().unwrap_or("");
        let expected_version = note["version"].as_i64().unwrap_or_default();
        let base_revision: String = transaction
            .query_row(
                "SELECT revision_id FROM notes WHERE id = ?1",
                [note_id],
                |row| row.get(0),
            )
            .map_err(database_error)?;
        if mode == "copy" {
            let current = note_row(&transaction, note_id)?
                .ok_or_else(|| failure_value(404, "來源筆記已不存在。"))?;
            let copy_id = new_id("note");
            let revision = new_id("rev");
            let copied = json!({ "id": copy_id, "workspace_id": target_workspace_id, "path": current.path,
                "title": current.value["title"], "body": current.value["body"], "version": 1, "embedding_status": "pending" });
            transaction.execute(
                "INSERT INTO notes(id,workspace_id,path,title,body,version,revision_id) VALUES(?1,?2,?3,?4,?5,1,?6)",
                params![copy_id, target_workspace_id, current.path, current.value["title"].as_str().unwrap_or(""), current.value["body"].as_str().unwrap_or(""), revision],
            ).map_err(note_insert_error)?;
            record_operation(
                &transaction,
                "note",
                &copy_id,
                target_workspace_id,
                None,
                &revision,
                &copied,
                Some(&group),
            )?;
            changed.push(json!({ "id": copy_id, "path": current.path, "mode": "copy" }));
        } else {
            let revision = new_id("rev");
            let next_version = expected_version + 1;
            transaction
                .execute(
                    "DELETE FROM note_tag_names WHERE workspace_id = ?1 AND note_id = ?2",
                    params![source_workspace_id, note_id],
                )
                .map_err(database_error)?;
            transaction
                .execute(
                    "DELETE FROM note_tag_tokens WHERE workspace_id = ?1 AND note_id = ?2",
                    params![source_workspace_id, note_id],
                )
                .map_err(database_error)?;
            transaction
                .execute(
                    "DELETE FROM note_tag_index WHERE workspace_id = ?1 AND note_id = ?2",
                    params![source_workspace_id, note_id],
                )
                .map_err(database_error)?;
            let rows = transaction.execute(
                "UPDATE notes SET workspace_id = ?1, version = ?2, revision_id = ?3, embedding_status = 'pending',
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?4 AND workspace_id = ?5 AND version = ?6",
                params![target_workspace_id, next_version, revision, note_id, source_workspace_id, expected_version],
            ).map_err(note_update_error)?;
            if rows != 1 {
                return Err(failure_value(409, "來源筆記版本已變更；移轉交易回復。"));
            }
            let updated = note_row(&transaction, note_id)?
                .ok_or_else(|| failure_value(404, "移轉後找不到筆記。"))?;
            record_operation(
                &transaction,
                "note",
                note_id,
                target_workspace_id,
                Some(&base_revision),
                &revision,
                &updated.value,
                Some(&group),
            )?;
            if let Some(anchor) = note["anchor"].as_object() {
                let conversation_id = anchor.get("id").and_then(Value::as_str).unwrap_or("");
                let base: String = transaction
                    .query_row(
                        "SELECT revision_id FROM conversations WHERE id = ?1",
                        [conversation_id],
                        |row| row.get(0),
                    )
                    .map_err(database_error)?;
                let conversation_revision = new_id("rev");
                let changed = transaction.execute(
                    "UPDATE conversations SET workspace_id = ?1, revision_id = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                     WHERE id = ?3 AND workspace_id = ?4 AND note_id = ?5",
                    params![target_workspace_id, conversation_revision, conversation_id, source_workspace_id, note_id],
                ).map_err(database_error)?;
                if changed != 1 {
                    return Err(failure_value(409, "錨定對話已變更；移轉交易回復。"));
                }
                let moved_conversation = conversation_by_id(&transaction, conversation_id)?
                    .ok_or_else(|| failure_value(404, "找不到錨定對話。"))?;
                record_operation(
                    &transaction,
                    "conversation",
                    conversation_id,
                    target_workspace_id,
                    Some(&base),
                    &conversation_revision,
                    &moved_conversation,
                    Some(&group),
                )?;
            }
            changed.push(json!({ "id": note_id, "path": note["path"], "mode": "move" }));
        }
    }
    invalidate_tag_page_index(&transaction, source_workspace_id)?;
    invalidate_tag_page_index(&transaction, target_workspace_id)?;
    Ok(json!({
        "mode": mode,
        "moved": if mode == "move" { changed.clone() } else { Vec::new() },
        "copied": if mode == "copy" { changed } else { Vec::new() },
        "skippedConflicts": conflicts,
        "failedPaths": []
    }))
}
