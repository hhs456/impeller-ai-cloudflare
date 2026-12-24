use super::{database_error, failure_value, list_notes, workspace_exists};
use rusqlite::{Connection, Transaction};
use serde_json::{Value, json};

pub(super) fn wiki_snapshot(connection: &Connection, workspace_id: &str) -> Result<Value, (u16, Value)> {
    workspace_exists(connection, workspace_id)?;
    let (count, body_bytes): (i64, i64) = connection
        .query_row(
            "SELECT count(*), coalesce(sum(length(CAST(body AS BLOB))), 0)
             FROM notes WHERE workspace_id = ?1",
            [workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(database_error)?;
    if count > 500 || body_bytes > 1024 * 1024 {
        return Err(failure_value(
            503,
            "工作區筆記超出 Wiki 連結檢查上限（500 篇或正文合計 1 MiB）。",
        ));
    }
    list_notes(connection, workspace_id)
}

pub(super) fn wiki_membership(connection: &Connection, workspace_id: &str) -> Result<Value, (u16, Value)> {
    let mut statement = connection
        .prepare("SELECT id, version FROM notes WHERE workspace_id = ?1 ORDER BY path COLLATE NOCASE, path, id LIMIT 501")
        .map_err(database_error)?;
    let rows = statement
        .query_map([workspace_id], |row| {
            Ok(json!([row.get::<_, String>(0)?, row.get::<_, i64>(1)?]))
        })
        .map_err(database_error)?;
    Ok(Value::Array(
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(database_error)?,
    ))
}

pub(super) fn wiki_frontmatter(body: &str) -> Option<&str> {
    let rest = body.strip_prefix('\u{feff}').unwrap_or(body)
        .strip_prefix("---")?.trim_start_matches([' ', '\t']);
    let source = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix(['\r', '\n']))?;
    for (i, _) in source.match_indices("---") {
        if i != 0 && !source[..i].ends_with(['\r', '\n', '\u{2028}', '\u{2029}']) {
            continue;
        }
        let tail = source[i + 3..].trim_start_matches([' ', '\t']);
        if tail.is_empty() || tail.starts_with(['\r', '\n', '\u{2028}', '\u{2029}']) {
            return Some(&source[..i]);
        }
    }
    None
}

// One-shot synthetic workloads on the calling test thread only.
#[cfg(test)]
thread_local! {
    pub(super) static WIKI_WORKLOAD: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) };
}

pub(super) fn validate_wiki_change(
    transaction: &Transaction<'_>,
    workspace_id: &str,
    candidate: &Value,
    deleting: bool,
) -> Result<(), (u16, Value)> {
    validate_snapshot(wiki_snapshot(transaction, workspace_id)?, candidate, deleting)
}

pub(super) fn validate_sync_note(
    transaction: &Transaction<'_>,
    workspace_id: &str,
    candidate: &Value,
    created: bool,
) -> Result<(), (u16, Value)> {
    if created {
        if wiki_frontmatter(candidate["body"].as_str().unwrap_or_default()).is_none() {
            return Ok(());
        }
        let mut snapshot = wiki_snapshot(transaction, workspace_id)?;
        let original = snapshot["notes"]
            .as_array_mut()
            .and_then(|notes| notes.iter_mut().find(|n| n["id"] == candidate["id"]))
            .ok_or_else(|| failure_value(409, "找不到副本。"))?;
        original["body"] = json!("");
        return validate_snapshot(snapshot, candidate, false);
    }
    {
        // Plain body edits cannot change the name or aliases of an existing target.
        if let (Some(id), Some(path), Some(body)) = (
            candidate["id"].as_str(),
            candidate["path"].as_str(),
            candidate["body"].as_str(),
        ) {
            let original = transaction.query_row(
                "SELECT path,body FROM notes WHERE workspace_id=?1 AND id=?2",
                rusqlite::params![workspace_id, id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            );
            if let Ok((previous, text)) = original {
                if previous == path && wiki_frontmatter(&text) == wiki_frontmatter(body) {
                    return Ok(());
                }
            }
        }
    }
    validate_wiki_change(transaction, workspace_id, candidate, false)
}

fn validate_snapshot(mut snapshot:Value,candidate:&Value,deleting:bool)->Result<(),(u16,Value)> {
    snapshot["deleting"] = json!(deleting);
    snapshot["candidate"] = candidate.clone();
    let result = run_rules("wiki.validate", &snapshot)?;
    let unavailable = || failure_value(503, "無法完整檢查 Wiki 連結，請稍後再試。");
    if result == "clear" {
        return Ok(());
    }
    let error: Value = serde_json::from_str(&result).map_err(|_| unavailable())?;
    let status = if error["code"] == "wiki_snapshot_limit" { 503 } else { 409 };
    Err((status, error))
}

fn transfer_path_without_extension(value: &str) -> &str {
    if value
        .as_bytes()
        .last_chunk::<3>()
        .is_some_and(|suffix| suffix.eq_ignore_ascii_case(b".md"))
    {
        &value[..value.len() - 3]
    } else {
        value
    }
}

pub(super) fn transfer_target_without_extension(value: &str) -> String {
    transfer_path_without_extension(value).to_lowercase()
}

pub(super) fn transfer_note_matches_target(note: &Value, target: &str) -> bool {
    let path = note["path"].as_str().unwrap_or_default();
    let target = target.to_lowercase();
    [
        note["title"].as_str().unwrap_or_default(),
        path,
        transfer_path_without_extension(path),
    ]
    .iter()
    .any(|candidate| candidate.to_lowercase() == target)
}

pub(super) fn extract_transfer_wiki_links(markdown: &str) -> Vec<String> {
    let mut links = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut remaining = markdown;
    while let Some(start) = remaining.find("[[") {
        let candidate = &remaining[start + 2..];
        let Some(end) = candidate.find(']') else {
            break;
        };
        let content = &candidate[..end];
        let (reference, has_valid_label) = content
            .split_once('|')
            .map_or((content, true), |(reference, label)| {
                (reference, !label.is_empty())
            });
        let (target, has_valid_fragment) = reference
            .split_once('#')
            .map_or((reference, true), |(target, fragment)| {
                (target, !fragment.is_empty())
            });
        // Match the Worker pattern: optional fragments and labels cannot be empty.
        if !candidate[end..].starts_with("]]")
            || target.is_empty()
            || !has_valid_fragment
            || !has_valid_label
        {
            remaining = &remaining[start + 1..];
            continue;
        }
        let target = target.trim();
        if !target.is_empty() {
            let target = transfer_path_without_extension(target).to_string();
            if seen.insert(target.clone()) {
                links.push(target);
            }
        }
        remaining = &candidate[end + 2..];
    }
    links
}

pub(super) fn run_rules(entry: &str, snapshot: &Value) -> Result<String, (u16, Value)> {
    use rquickjs::{Context, Function, Runtime};
    let unavailable = || failure_value(503, "無法完整檢查 Wiki 連結，請稍後再試。");
    // Only bundled code runs here. Note contents are passed as data, never evaluated.
    let runtime = Runtime::new().map_err(|_| unavailable())?;
    runtime.set_memory_limit(128 * 1024 * 1024);
    let start = std::time::Instant::now();
    runtime.set_interrupt_handler(Some(Box::new(move || start.elapsed().as_secs() >= 5)));
    let context = Context::full(&runtime).map_err(|_| unavailable())?;
    let result = context.with(|ctx| -> rquickjs::Result<String> {
        ctx.eval::<(), _>(include_str!(concat!(env!("OUT_DIR"), "/wiki-check.js")))?;
        #[cfg(test)]
        if entry == "wiki.validate" && let Some(workload) = WIKI_WORKLOAD.take() {
            ctx.eval::<(), _>(workload)?;
        }
        let check: Function = ctx.eval(entry)?;
        let bytes = Function::new(ctx.clone(), |text: String| text.len())?;
        check.call((snapshot.to_string(), bytes))
    }).map_err(|_| unavailable())?;
    Ok(result)
}
