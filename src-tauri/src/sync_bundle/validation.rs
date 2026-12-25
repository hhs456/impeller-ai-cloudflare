use super::*;

// Validate links at their operation, including forward references in a migration group.
pub(super) fn validate_history(ops: &[Operation], initial: bool) -> Result<(), Error> {
    let mut seen = HashMap::new();
    let mut first = HashMap::new();
    for op in ops {
        first
            .entry((op.resource_type.as_str(), op.resource_id.as_str()))
            .or_insert(op);
    }
    for op in ops {
        let kind = op.resource_type.as_str();
        let key = (kind, op.resource_id.as_str());
        let prior: Option<&Operation> = seen.insert(key, op);
        if !matches!(kind, "message" | "ai_call") {
            continue;
        }
        let Change::Upsert(data) = &op.change else {
            continue;
        };
        if let Some(Operation {
            change: Change::Upsert(old),
            ..
        }) = prior
        {
            if kind == "message"
                && (old["role"] != data["role"]
                    || old["replyToMessageId"] != data["replyToMessageId"])
            {
                return Err(Error::Invalid);
            }
        }
        let lookup = |key| {
            if let Some(target) = seen.get(&key) {
                return Ok(Some(*target));
            }
            match first.get(&key) {
                Some(target) if op.group_id.is_some() && target.group_id == op.group_id => {
                    Ok(Some(*target))
                }
                // A later update or deletion can refer to a resource in a prior bundle.
                target if !initial && target.is_none_or(|t| t.base_revision_id.is_some()) => {
                    Ok(None)
                }
                _ => Err(Error::Invalid),
            }
        };
        let scope = op.scope_id.as_str();
        if scope != "global" {
            match lookup(("conversation", scope))? {
                Some(target) if !matches!(target.change, Change::Upsert(_)) => {
                    return Err(Error::Invalid);
                }
                _ => (),
            }
        }
        for (field, role) in [
            ("replyToMessageId", "user"),
            ("selectedReplyId", "assistant"),
            ("messageId", "assistant"),
        ] {
            let Some(id) = data[field].as_str() else {
                continue;
            };
            let Some(target) = lookup(("message", id))? else {
                continue;
            };
            let Change::Upsert(m) = &target.change else {
                return Err(Error::Invalid);
            };
            if target.scope_id != scope
                || m["role"] != role
                || (field == "selectedReplyId" && m["replyToMessageId"] != op.resource_id)
            {
                return Err(Error::Invalid);
            }
        }
    }
    // A tombstone must not strand a surviving link after rollback or cascade.
    for (&(kind, _), op) in &seen {
        if !matches!(kind, "message" | "ai_call") {
            continue;
        }
        let Change::Upsert(data) = &op.change else {
            continue;
        };
        for (field, target) in [
            ("conversationId", "conversation"),
            ("replyToMessageId", "message"),
            ("selectedReplyId", "message"),
            ("messageId", "message"),
        ] {
            if let Some(id) = data[field].as_str() {
                if seen
                    .get(&(target, id))
                    .is_some_and(|t| !matches!(t.change, Change::Upsert(_)))
                {
                    return Err(Error::Invalid);
                }
            }
        }
    }
    Ok(())
}

// Local rows may already reflect later moves or deletions. Resolve against the frozen prefix.
pub(super) fn validate_references(ops: &[Operation], initial: bool) -> Result<(), Error> {
    let mut workspaces = HashSet::new();
    let mut removed = HashSet::new();
    let mut notes = HashMap::new();
    let mut anchors = HashMap::new();
    for op in ops {
        let id = op.resource_id.as_str();
        let scope = op.scope_id.as_str();
        let exists = |w: &str| !removed.contains(w) && (!initial || workspaces.contains(w));
        match (op.resource_type.as_str(), &op.change) {
            ("workspace", Change::Upsert(_)) => {
                workspaces.insert(id);
            }
            ("workspace", Change::Tombstone) => {
                removed.insert(id);
            }
            ("note" | "tag" | "conversation", Change::Upsert(_)) if !exists(scope) => {
                return Err(Error::Invalid);
            }
            ("note", change) => {
                notes.insert(id, matches!(change, Change::Upsert(_)).then_some(scope));
            }
            ("conversation", Change::Upsert(data)) => {
                if data["sourceWorkspaceIds"]
                    .as_array()
                    .ok_or(Error::Invalid)?
                    .iter()
                    .any(|s| !exists(s.as_str().unwrap_or("")))
                {
                    return Err(Error::Invalid);
                }
                anchors.remove(id);
                if let Some(note) = data["noteId"].as_str() {
                    if notes.get(note).map_or(initial, |w| *w != Some(scope)) {
                        return Err(Error::Invalid);
                    }
                    anchors.insert(id, (note, scope));
                }
            }
            ("conversation", Change::Tombstone) => {
                anchors.remove(id);
            }
            _ => (),
        }
    }
    for (note, scope) in anchors.values() {
        if removed.contains(scope) || notes.get(note).is_some_and(|w| *w != Some(*scope)) {
            return Err(Error::Invalid);
        }
    }
    validate_history(ops, initial)
}

// Validate the entire staged queue, including operations after any pinned
// prefix. Keep only references in memory, not historical bodies or tool results.
pub(in crate::local_db) fn validate_backup_references(db: &Connection) -> Result<(), Error> {
    let mut stmt = db.prepare(
        "SELECT resource_type, resource_id, scope_id, base_revision_id, group_id, payload_json, op_id, new_revision_id
         FROM sync_outbox ORDER BY rowid",
    )?;
    let mut rows = stmt.query([])?;
    let mut ops = Vec::new();
    while let Some(row) = rows.next()? {
        let kind: String = row.get(0)?;
        let id: String = row.get(1)?;
        let scope: String = row.get(2)?;
        let mut change = project(&kind, &id, &scope, row.get_ref(5)?.as_str().map_err(|_| Error::Invalid)?)?;
        if let Change::Upsert(Value::Object(fields)) = &mut change {
            fields.retain(|k, _| matches!(k.as_str(),
                "noteId" | "sourceWorkspaceIds" | "conversationId" | "role" |
                "replyToMessageId" | "selectedReplyId" | "messageId"));
        }
        ops.push(Operation {
            op_id: row.get(6)?,
            resource_type: kind,
            resource_id: id,
            scope_id: scope,
            base_revision_id: row.get(3)?,
            note_history: None,
            new_revision_id: row.get(7)?,
            group_id: row.get(4)?,
            change,
        });
    }
    // The archive may already have uploaded an earlier prefix.
    validate_references(&ops, false)
}
