use super::*;
use std::collections::HashSet;

pub(super) fn run(db: &Connection, input: Value) -> Result<Value, (u16, Value)> {
    let bad = || failure_value(400, "請檢查操作、標籤及選取的筆記。");
    let stale = || failure_value(409, "選取的筆記已變更，請重新載入。");
    let scope = input["workspaceId"].as_str().ok_or_else(bad)?;
    let action = input["action"].as_str().ok_or_else(bad)?;
    let items = input["items"]
        .as_array()
        .filter(|a| a.len() <= 500)
        .ok_or_else(bad)?;
    let tx = db.unchecked_transaction().map_err(database_error)?;
    workspace_exists(&tx, scope)?;
    let roots = folders::selection(&tx, scope, &input)?;
    if items.is_empty() && (action != "delete" || roots.is_empty()) {
        return Err(bad());
    }
    if action == "delete" && !roots.is_empty() {
        let remove = folders::list(&tx, scope)?
            .into_iter()
            .filter(|p| roots.iter().any(|r| folders::under(p, r)))
            .collect();
        folders::Change {
            add: vec![],
            remove,
        }
        .save(&tx, scope, None)?;
    }
    let mut seen = HashSet::new();
    let mut changed = 0;
    for item in items {
        let id = item["id"].as_str().ok_or_else(bad)?;
        let note = note_row(&tx, id)?.ok_or_else(stale)?;
        if !seen.insert(id)
            || note.workspace_id != scope
            || item["version"] != note.version
            || item["path"] != note.path
        {
            return Err(stale());
        }
        match action {
            "delete" => notes::delete_in(&tx, id)?,
            "add" | "remove" => {
                let label = input["label"].as_str().ok_or_else(bad)?;
                let body = note.value["body"].as_str().ok_or_else(stale)?;
                let raw = wiki::run_rules(
                    "wiki.batchTag",
                    &json!({"body":body,"label":label,"remove":action=="remove"}),
                )?;
                let next: String = serde_json::from_str(&raw).map_err(|_| {
                    failure_value(409, "標籤格式不符或無法安全改寫 Markdown，整批取消。")
                })?;
                if next == body {
                    continue;
                }
                notes::update_in(&tx, id, json!({"body":next,"version":note.version}), false)?;
            }
            "index" => {}
            _ => return Err(bad()),
        }
        changed += 1;
    }
    tx.commit().map_err(database_error)?;
    if action == "index" {
        indexes::update(db, scope, tags::IndexMode::Selected(&seen))?;
    }
    let warning = action != "index" && indexes::maintain(db, scope, false).is_err();
    Ok(json!({"changed":changed,"indexWarning":warning}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn batch_notes_atomic() {
        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();
        let ws = create_workspace(&db, Some(r#"{"name":"test"}"#)).unwrap();
        let scope = &ws["workspace"]["id"];
        let mut items = vec![];
        for path in ["a.md", "b.md"] {
            let n = create_note(
                &db,
                Some(
                    &json!({"workspaceId":scope,"path":path,"body":"text \x60#tag\x60"})
                        .to_string(),
                ),
            )
            .unwrap();
            items.push(json!({"id":n["note"]["id"],"version":1,"path":path}));
        }
        let call = |action: &str, items: &[Value]| {
            run(
                &db,
                json!({"workspaceId":scope,"items":items,"action":action,"label":"tag"}),
            )
        };
        assert_eq!(call("add", &items).unwrap()["changed"], 2);
        for i in &mut items {
            i["version"] = json!(2)
        }
        assert_eq!(call("remove", &items).unwrap()["changed"], 2);
        for i in &mut items {
            i["version"] = json!(3)
        }
        call("index", &items).unwrap();
        items[1]["version"] = json!(2);
        assert!(call("delete", &items).is_err());
        items[1]["version"] = json!(3);
        assert_eq!(call("delete", &items).unwrap()["changed"], 2);
    }
}
