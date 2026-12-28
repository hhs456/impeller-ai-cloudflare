use super::*;

pub(super) fn run(db: &Connection, input: Value, preview: bool) -> Result<Value, (u16, Value)> {
    let field = |key: &str| {
        input[key]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| failure_value(400, "移動資料不完整。"))
    };
    let source = field("sourceWorkspaceId")?;
    let target = field("targetWorkspaceId")?;
    let kind = field("kind")?;
    let id = field("itemId")?;
    if source == target || !matches!(kind, "note" | "conversation") {
        return Err(failure_value(400, "請選擇其他工作區。"));
    }
    let tx = db.unchecked_transaction().map_err(database_error)?;
    let from = get_workspace(&tx, source)?;
    let to = get_workspace(&tx, target)?;
    let stale = || failure_value(409, "移動內容或關聯已變更，請重新預覽。");
    let chat = if kind == "conversation" {
        Some(conversation_by_id(&tx, id)?.ok_or_else(stale)?)
    } else {
        conversation_for_note(&tx, id)?
    };
    let note_id = if kind == "note" {
        Some(id)
    } else {
        chat.as_ref().and_then(|c| c["note_id"].as_str())
    };
    let mut note = Value::Null;
    let mut plan = json!({"conflicts":[],"blocked":[],"linkImpacts":[]});
    let mut args = Value::Null;
    if let Some(n) = note_id {
        note = note_row(&tx, n)?.ok_or_else(stale)?.value;
        args = json!({"targetWorkspaceId":target,"mode":"move","noteIds":[n],"notePaths":[note["path"]],"expectedVersions":[note["version"]],"expectedConflicts":[]});
        plan = agent_transfer_plan(&tx, source, &args)?;
        if plan["notes"][0]["anchor"]["id"].as_str() != chat.as_ref().and_then(|c| c["id"].as_str())
        {
            return Err(stale());
        }
    }
    let mut revision = None;
    if let Some(c) = &chat {
        if c["workspace_id"] != source {
            return Err(stale());
        }
        let cid = c["id"].as_str().ok_or_else(stale)?;
        let (rev,busy,refs):(String,bool,bool)=tx.query_row("SELECT revision_id,
        EXISTS(SELECT 1 FROM native_agent_runs WHERE conversation_id=?1 AND state IN ('processing','waiting')) OR
        EXISTS(SELECT 1 FROM native_agent_approvals WHERE conversation_id=?1 AND status IN ('pending','approved')),
        EXISTS(SELECT 1 FROM conversation_note_sources WHERE conversation_id=?1 AND note_id IS NOT ?2) OR
        EXISTS(SELECT 1 FROM conversation_file_sources WHERE conversation_id=?1 AND file_id NOT IN (SELECT file_id FROM shared_files) AND file_id NOT IN (SELECT id FROM workspace_files WHERE workspace_id=?3))
        FROM conversations WHERE id=?1",params![cid,note_id,target],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(database_error)?;
        revision = Some(rev);
        let blocked = plan["blocked"].as_array_mut().unwrap();
        if busy && blocked.is_empty() {
            blocked.push(json!("請先完成對話中待處理的操作。"))
        }
        if refs {
            blocked.push(json!("請先移除無法帶往目標工作區的筆記或非共享檔案來源。"))
        }
    }
    let mut links = Vec::new();
    for impact in plan["linkImpacts"].as_array().unwrap() {
        let mut link = json!({"direction":impact["direction"],"target":impact["target"]});
        if impact["direction"] == "incoming" {
            let path = impact["sourcePath"].as_str().ok_or_else(stale)?;
            let source_id: String = tx
                .query_row(
                    "SELECT id FROM notes WHERE workspace_id=?1 AND path=?2",
                    params![source, path],
                    |r| r.get(0),
                )
                .map_err(database_error)?;
            link["noteId"] = json!(source_id);
            link["path"] = json!(path);
            link["title"] = impact["sourceTitle"].clone();
        }
        links.push(link);
    }
    let snapshot = json!({"source":source,"target":target,"item":id,"kind":kind,"version":note["version"],"noteRevision":plan["notes"][0]["revision"],"chatRevision":revision,"conflicts":plan["conflicts"],"links":links,"blocked":plan["blocked"]});
    if preview {
        return Ok(
            json!({"kind":kind,"sourceWorkspace":from["workspace"],"targetWorkspace":to["workspace"],"note":note,"conversation":chat,"snapshot":snapshot,"blocked":plan["blocked"]}),
        );
    }
    if input["snapshot"] != snapshot
        || input["expectedVersion"] != snapshot["version"]
        || plan["conflicts"] != json!([])
        || plan["blocked"] != json!([])
    {
        return Err(stale());
    }
    if let Some(n) = note_id {
        apply_transfer(&tx, source, &args, &plan)?;
        note = note_row(&tx, n)?.ok_or_else(stale)?.value;
    } else {
        let rev = new_id("rev");
        if tx.execute("UPDATE conversations SET workspace_id=?1,revision_id=?2,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?3 AND workspace_id=?4 AND note_id IS NULL AND revision_id=?5",params![target,rev,id,source,revision]).map_err(database_error)?!=1{return Err(stale())}
        let moved = conversation_by_id(&tx, id)?.ok_or_else(stale)?;
        record_operation(
            &tx,
            "conversation",
            id,
            target,
            revision.as_deref(),
            &rev,
            &moved,
            None,
        )?;
    }
    let moved = if let Some(c) = chat {
        Some(conversation_by_id(&tx, c["id"].as_str().ok_or_else(stale)?)?.ok_or_else(stale)?)
    } else {
        None
    };
    tx.commit().map_err(database_error)?;
    Ok(json!({"note":note,"conversation":moved}))
}

#[test]
fn manual_move_checks_snapshot_conflicts_and_anchor() {
    let store = LocalStore::open(std::path::Path::new(":memory:")).unwrap();
    let post = |path: &str, data: Value| {
        let r = store.ui_request(path, "POST", Some(&data.to_string()), false);
        assert_eq!(r.status, 200, "{} {:?}", path, r.body);
        r.body
    };
    let a = post("/api/workspaces", json!({"name":"A"}))["workspace"]["id"].clone();
    let b = post("/api/workspaces", json!({"name":"B"}))["workspace"]["id"].clone();
    let note = post(
        "/api/notes",
        json!({"workspaceId":a,"path":"one.md","body":"test"}),
    )["note"]["id"]
        .clone();
    let anchored =
        post("/api/conversations", json!({"workspaceId":a,"noteId":note}))["conversation"]["id"]
            .clone();
    let plain = post("/api/conversations", json!({"workspaceId":a}))["conversation"]["id"].clone();
    for (kind, id, src, dst) in [
        ("conversation", &plain, &a, &b),
        ("note", &note, &a, &b),
        ("conversation", &anchored, &b, &a),
    ] {
        let mut input =
            json!({"kind":kind,"itemId":id,"sourceWorkspaceId":src,"targetWorkspaceId":dst});
        let preview = post("/api/workspace-moves/preview", input.clone());
        input["snapshot"] = preview["snapshot"].clone();
        input["expectedVersion"] = preview["snapshot"]["version"].clone();
        let mut wrong = input.clone();
        wrong["snapshot"]["version"] = json!(-1);
        assert_eq!(
            store
                .ui_request(
                    "/api/workspace-moves",
                    "POST",
                    Some(&wrong.to_string()),
                    false
                )
                .status,
            409
        );
        let moved = post("/api/workspace-moves", input);
        assert_eq!(&moved["conversation"]["workspace_id"], dst);
        if id != &plain {
            assert_eq!(&moved["note"]["workspace_id"], dst)
        }
    }
    post(
        "/api/notes",
        json!({"workspaceId":b,"path":"one.md","body":"existing"}),
    );
    let mut input =
        json!({"kind":"note","itemId":note,"sourceWorkspaceId":a,"targetWorkspaceId":b});
    let preview = post("/api/workspace-moves/preview", input.clone());
    assert_eq!(preview["snapshot"]["conflicts"], json!(["one.md"]));
    input["snapshot"] = preview["snapshot"].clone();
    input["expectedVersion"] = preview["snapshot"]["version"].clone();
    assert_eq!(
        store
            .ui_request(
                "/api/workspace-moves",
                "POST",
                Some(&input.to_string()),
                false
            )
            .status,
        409
    );
}
