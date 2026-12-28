use super::{conversation_by_id, tags, LocalStore};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

pub(crate) fn supports(name: &str) -> bool {
    matches!(
        name,
        "search_notes_keyword" | "search_notes_by_tag" | "get_note_outline" | "read_note_section"
    )
}

pub(crate) fn execute(
    store: &LocalStore,
    chat: &str,
    once: bool,
    name: &str,
    raw: &str,
    offset: usize,
) -> Value {
    let result = (|| {
        let db = store.connection.lock().map_err(|_| "資料庫忙碌")?;
        let c = conversation_by_id(&db, chat)
            .ok()
            .flatten()
            .ok_or("找不到對話")?;
        if !once && c["notes_enabled"] != 1 {
            return Err("本輪未授權筆記");
        }
        let ws = c["workspace_id"].as_str().ok_or("找不到工作區")?;
        let args: Value = serde_json::from_str(raw).map_err(|_| "參數無效")?;
        retrieve(&db, ws, name, &args, offset)
    })();
    result.unwrap_or_else(|msg| {
        // A stale outline can be refreshed within the remaining tool budget.
        let status = if msg.contains("重新取得大綱") { "需更新大綱" } else { "失敗" };
        json!({"content":msg,"toolEvent":{"status":status}})
    })
}

const FAILED: &str = "本機查詢失敗";
pub(super) fn retrieve(
    db: &Connection,
    ws: &str,
    name: &str,
    a: &Value,
    offset: usize,
) -> Result<Value, &'static str> {
    let string = |key: &str| {
        a[key]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.contains('\0') && s.chars().count() <= 500)
            .ok_or("參數無效")
    };
    let count = a.as_object().ok_or("參數無效")?.len();
    let mut more = false;
    let mut rows = match (name, count) {
        ("search_notes_keyword", 1) => {
            let term = string("query")?;
            let mut stmt=db.prepare("SELECT id,path,title,version,substr(body,max(1,instr(lower(body),lower(?2))-80),240)
                FROM notes WHERE workspace_id=?1 AND (instr(lower(title),lower(?2)) OR instr(lower(path),lower(?2)) OR instr(lower(body),lower(?2)))
                ORDER BY updated_at DESC,id LIMIT 6").map_err(|_|FAILED)?;
            let mut hits=stmt.query_map([ws,term],|r|Ok(json!({"id":r.get::<_,String>(0)?,"path":r.get::<_,String>(1)?,"title":r.get::<_,String>(2)?,
                "version":r.get::<_,i64>(3)?,"excerpt":r.get::<_,String>(4)?}))).map_err(|_|FAILED)?.collect::<Result<Vec<_>,_>>().map_err(|_|FAILED)?;
            more = hits.len() > 5;
            hits.truncate(5);
            hits
        }
        ("search_notes_by_tag", 1) => {
            let key = tags::tag_key(string("tag")?.trim_start_matches('#').trim());
            if key.is_empty() {
                return Err("標籤無效");
            }
            if tags::tag_index_state(db, ws).map_err(|_| FAILED)?["status"] != "ready" {
                return Err("標籤索引未就緒，請先重建索引");
            }
            let id:Option<String>=db.query_row("SELECT n.tag_id FROM tag_names n JOIN tag_pages p ON p.id=n.tag_id AND p.workspace_id=n.workspace_id
                WHERE n.workspace_id=?1 AND n.key=?2 AND p.status='active'",[ws,&key],|r|r.get(0)).optional().map_err(|_|FAILED)?;
            if let Some(id) = id {
                let page =
                    tags::list_workspace_tag_notes(db, ws, &id, "?limit=5").map_err(|_| FAILED)?;
                more = page["hasMore"] == true;
                page["notes"].as_array().ok_or(FAILED)?.clone()
            } else {
                vec![]
            }
        }
        ("get_note_outline", 1) | ("read_note_section", 3) => {
            let id = string("noteId")?;
            let (path, title, version, body): (String, String, i64, String) = db
                .query_row(
                    "SELECT path,title,version,body FROM notes WHERE workspace_id=?1 AND id=?2",
                    [ws, id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .map_err(|_| "目前工作區找不到筆記")?;
            let mut row = json!({"id":id,"path":path,"title":title,"version":version});
            let headings = outline(&body);
            if name == "get_note_outline" {
                more = headings.len() > 100;
                row["outline"]=Value::Array(headings.iter().take(100).map(|h|json!({"line":h.line,"level":h.level,"title":h.title.chars().take(80).collect::<String>()})).collect());
            } else {
                if a["version"].as_i64() != Some(version) {
                    return Err("版本已變更，請重新取得大綱");
                }
                let line = a["line"].as_u64().ok_or("章節行號無效")?;
                let i = headings
                    .iter()
                    .position(|h| h.line as u64 == line)
                    .ok_or("章節不存在，請重新取得大綱")?;
                let start = &headings[i];
                let end = headings[i + 1..]
                    .iter()
                    .find(|h| h.level <= start.level)
                    .map_or(body.len(), |h| h.byte);
                let section = &body[start.byte..end];
                more = section.chars().count() > 8000;
                row["line"] = json!(line);
                row["section"] = json!(section.chars().take(8000).collect::<String>());
            }
            vec![row]
        }
        _ => return Err("參數無效"),
    };
    let mut sources = vec![];
    for (i, row) in rows.iter_mut().enumerate() {
        row["citation"] = json!(format!("[N{}]", offset + i + 1));
        let excerpt = ["excerpt", "section", "matched_labels", "title"]
            .iter()
            .find_map(|k| row[*k].as_str())
            .unwrap_or("");
        sources.push(json!({"type":"note","noteId":row["id"],"title":row["title"],"path":row["path"],"excerpt":excerpt.chars().take(240).collect::<String>()}));
    }
    Ok(json!({"sources":sources,"content":json!({"results":rows,"truncated":more}).to_string()}))
}

struct Heading<'a> {
    line: usize,
    level: usize,
    byte: usize,
    title: &'a str,
}

fn outline(body: &str) -> Vec<Heading<'_>> {
    let mut headings = vec![];
    let mut fence = None;
    let mut byte = 0;
    for (i, raw) in body.split_inclusive('\n').enumerate() {
        let start = byte;
        byte += raw.len();
        let line = raw.trim_end_matches(['\r', '\n']);
        let s = line.trim_start_matches(' ');
        if line.len() - s.len() > 3 {
            continue;
        }
        if let Some((marker, n)) = fence {
            let rest = s.trim_start_matches(marker);
            if s.len() - rest.len() >= n && rest.trim().is_empty() {
                fence = None
            }
            continue;
        }
        if let Some(marker @ ('`' | '~')) = s.chars().next() {
            let rest = s.trim_start_matches(marker);
            let n = s.len() - rest.len();
            if n >= 3 && (marker == '~' || !rest.contains(marker)) {
                fence = Some((marker, n))
            }
            continue;
        }
        let rest = s.trim_start_matches('#');
        let level = s.len() - rest.len();
        if (1..=6).contains(&level) && (rest.is_empty() || rest.starts_with([' ', '\t'])) {
            let stripped = rest.trim_end().trim_end_matches('#');
            let title = if stripped.ends_with([' ', '\t']) {
                stripped
            } else {
                rest
            };
            headings.push(Heading {
                line: i + 1,
                level,
                byte: start,
                title: title.trim(),
            });
        }
    }
    headings
}
