import { noteTagKey, parseNoteHashtagOccurrences, parseNoteMarkdown } from "../shared/note-markdown";

export const NOTE_HASHTAG_INDEX_PAGE_SIZE = 24;
const NOTE_HASHTAG_PAYLOAD_MAX_BYTES = 1_500_000;

export type NoteHashtagScope = { owner_id: string; workspace_id: string };
export type IndexedHashtagNote = { id: string; version: number; title: string; body: string };
export type NoteHashtagIndexState = {
  status: "pending" | "ready" | "failed";
  indexed: number;
  total: number;
  enabled: boolean;
};

function collectHashtags(body: string) {
  const groups = new Map<string, { key: string; label: string; occurrences: number }>();
  for (const token of parseNoteHashtagOccurrences(body)) {
    const existing = groups.get(token.key);
    if (existing) existing.occurrences++;
    else groups.set(token.key, { key: token.key, label: token.label, occurrences: 1 });
  }
  return [...groups.values()];
}

function collectNames(note: IndexedHashtagNote) {
  const names = new Set<string>();
  const title = noteTagKey(note.title.trim());
  if (title) names.add(title);
  for (const alias of parseNoteMarkdown(note.body).aliases) {
    const key = noteTagKey(alias);
    if (key) names.add(key);
  }
  return [...names].sort();
}

export async function indexNoteHashtags(db: D1Database, scope: NoteHashtagScope, note: IndexedHashtagNote) {
  let tokens: ReturnType<typeof collectHashtags>;
  let names: string[];
  try {
    tokens = collectHashtags(note.body);
    names = collectNames(note);
  } catch (cause) {
    await markNoteHashtagIndexFailed(db, scope);
    throw cause;
  }
  const tokenPayload = JSON.stringify(tokens);
  const payloadBytes = new TextEncoder().encode(tokenPayload).byteLength;
  const namesPayload = JSON.stringify(names.map((key) => ({ key })));
  if (Math.max(payloadBytes, new TextEncoder().encode(namesPayload).byteLength) > NOTE_HASHTAG_PAYLOAD_MAX_BYTES) {
    await markNoteHashtagIndexFailed(db, scope);
    throw new Error("筆記標籤索引資料超出單次 D1 寫入上限。");
  }

  let existingNames: D1Result<{ key: string }>;
  try {
    existingNames = await db.prepare(`SELECT key FROM note_hashtag_names
      WHERE owner_id = ? AND workspace_id = ? AND note_id = ? ORDER BY key`)
      .bind(scope.owner_id, scope.workspace_id, note.id).all<{ key: string }>();
  } catch (cause) {
    await markNoteHashtagIndexFailed(db, scope);
    throw cause;
  }
  const previous = existingNames.results.map(({ key }) => key);
  const namesChanged = JSON.stringify(previous) !== JSON.stringify(names);
  const payload = namesPayload;
  const token = crypto.randomUUID();
  const statements: D1PreparedStatement[] = [
    db.prepare(`INSERT INTO note_hashtag_index_state (owner_id, workspace_id, status)
      VALUES (?, ?, 'pending') ON CONFLICT(owner_id, workspace_id) DO NOTHING`)
      .bind(scope.owner_id, scope.workspace_id),
    db.prepare(`INSERT INTO tag_write_assertions (owner_id, workspace_id, token, ok)
      SELECT ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ? AND version = ?)
        THEN 1 ELSE 0 END`)
      .bind(scope.owner_id, scope.workspace_id, token, note.id, scope.owner_id, scope.workspace_id, note.version),
    db.prepare(`DELETE FROM note_hashtag_tokens WHERE owner_id = ? AND workspace_id = ? AND source_note_id = ?`)
      .bind(scope.owner_id, scope.workspace_id, note.id)
  ];
  if (namesChanged) {
    statements.push(db.prepare(`DELETE FROM note_hashtag_names WHERE owner_id = ? AND workspace_id = ? AND note_id = ?`)
      .bind(scope.owner_id, scope.workspace_id, note.id));
    if (names.length) statements.push(db.prepare(`INSERT INTO note_hashtag_names (owner_id, workspace_id, key, note_id)
      SELECT ?, ?, json_extract(value, '$.key'), ? FROM json_each(?)
      WHERE EXISTS (SELECT 1 FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ? AND version = ?)`)
      .bind(scope.owner_id, scope.workspace_id, note.id, payload, note.id, scope.owner_id, scope.workspace_id, note.version));
  }
  if (tokens.length) statements.push(db.prepare(`INSERT INTO note_hashtag_tokens
    (owner_id, workspace_id, source_note_id, key, label, occurrences)
    SELECT ?, ?, ?, json_extract(value, '$.key'), json_extract(value, '$.label'), json_extract(value, '$.occurrences')
    FROM json_each(?) WHERE EXISTS (SELECT 1 FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ? AND version = ?)`)
    .bind(scope.owner_id, scope.workspace_id, note.id, tokenPayload, note.id, scope.owner_id, scope.workspace_id, note.version));
  statements.push(db.prepare(`INSERT INTO note_hashtag_index (owner_id, workspace_id, note_id, indexed_version)
    SELECT ?, ?, id, version FROM notes WHERE id = ? AND owner_id = ? AND workspace_id = ? AND version = ?
    ON CONFLICT(owner_id, workspace_id, note_id) DO UPDATE SET indexed_version = excluded.indexed_version`)
    .bind(scope.owner_id, scope.workspace_id, note.id, scope.owner_id, scope.workspace_id, note.version));
  statements.push(db.prepare("DELETE FROM tag_write_assertions WHERE owner_id = ? AND workspace_id = ? AND token = ?")
    .bind(scope.owner_id, scope.workspace_id, token));

  try {
    await db.batch(statements);
  } catch (cause) {
    await markNoteHashtagIndexFailed(db, scope);
    throw cause;
  }
}

async function markNoteHashtagIndexFailed(db: D1Database, scope: NoteHashtagScope) {
  await db.prepare(`INSERT INTO note_hashtag_index_state (owner_id, workspace_id, status)
    VALUES (?, ?, 'failed') ON CONFLICT(owner_id, workspace_id)
    DO UPDATE SET status = 'failed', updated_at = datetime('now')`)
    .bind(scope.owner_id, scope.workspace_id).run().catch(() => {});
}

export async function getNoteHashtagIndexState(db: D1Database, scope: NoteHashtagScope): Promise<NoteHashtagIndexState> {
  const [state, counts, stale] = await Promise.all([
    db.prepare("SELECT status, enabled FROM note_hashtag_index_state WHERE owner_id = ? AND workspace_id = ?")
      .bind(scope.owner_id, scope.workspace_id).first<{ status: NoteHashtagIndexState["status"]; enabled: number }>(),
    db.prepare(`SELECT count(*) AS total, sum(CASE WHEN i.indexed_version = n.version THEN 1 ELSE 0 END) AS indexed
      FROM notes n LEFT JOIN note_hashtag_index i ON i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.note_id = n.id
      WHERE n.owner_id = ? AND n.workspace_id = ?`).bind(scope.owner_id, scope.workspace_id)
      .first<{ total: number; indexed: number | null }>(),
    db.prepare(`SELECT 1 FROM notes n LEFT JOIN note_hashtag_index i ON i.owner_id = n.owner_id
      AND i.workspace_id = n.workspace_id AND i.note_id = n.id WHERE n.owner_id = ? AND n.workspace_id = ?
      AND (i.note_id IS NULL OR i.indexed_version != n.version) LIMIT 1`)
      .bind(scope.owner_id, scope.workspace_id).first()
  ]);
  return {
    status: stale ? state?.status === "failed" ? "failed" : "pending" : state?.status === "failed" ? "failed" : "ready",
    indexed: Number(counts?.indexed ?? 0), total: Number(counts?.total ?? 0), enabled: Boolean(state?.enabled)
  };
}

export async function runNoteHashtagIndexPage(db: D1Database, scope: NoteHashtagScope, pageSize = NOTE_HASHTAG_INDEX_PAGE_SIZE) {
  await db.prepare(`INSERT INTO note_hashtag_index_state (owner_id, workspace_id, status)
    VALUES (?, ?, 'pending') ON CONFLICT(owner_id, workspace_id) DO NOTHING`)
    .bind(scope.owner_id, scope.workspace_id).run();
  try {
    const page = await db.prepare(`SELECT n.id, n.version, n.title, n.body FROM notes n
      LEFT JOIN note_hashtag_index i ON i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.note_id = n.id
      WHERE n.owner_id = ? AND n.workspace_id = ? AND (i.note_id IS NULL OR i.indexed_version != n.version)
      ORDER BY n.id LIMIT ?`).bind(scope.owner_id, scope.workspace_id, Math.max(1, Math.min(64, pageSize)))
      .all<IndexedHashtagNote>();
    for (const note of page.results) await indexNoteHashtags(db, scope, note);
    const pending = await db.prepare(`SELECT 1 FROM notes n LEFT JOIN note_hashtag_index i
      ON i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id AND i.note_id = n.id
      WHERE n.owner_id = ? AND n.workspace_id = ? AND (i.note_id IS NULL OR i.indexed_version != n.version) LIMIT 1`)
      .bind(scope.owner_id, scope.workspace_id).first();
    await db.prepare(`UPDATE note_hashtag_index_state SET status = ?, cursor_note_id = ?, updated_at = datetime('now')
      WHERE owner_id = ? AND workspace_id = ?`)
      .bind(pending ? "pending" : "ready", page.results.at(-1)?.id ?? "", scope.owner_id, scope.workspace_id).run();
  } catch {
    await markNoteHashtagIndexFailed(db, scope);
  }
  return getNoteHashtagIndexState(db, scope);
}

export async function enableNoteHashtagTargets(db: D1Database, scope: NoteHashtagScope) {
  const result = await db.prepare(`UPDATE note_hashtag_index_state SET enabled = 1, updated_at = datetime('now')
    WHERE owner_id = ? AND workspace_id = ? AND status = 'ready'
    AND NOT EXISTS (SELECT 1 FROM notes n LEFT JOIN note_hashtag_index i ON i.owner_id = n.owner_id
      AND i.workspace_id = n.workspace_id AND i.note_id = n.id WHERE n.owner_id = ? AND n.workspace_id = ?
      AND (i.note_id IS NULL OR i.indexed_version != n.version))
    AND NOT EXISTS (SELECT 1 FROM note_hashtag_tokens t JOIN note_hashtag_index source_index
      ON source_index.owner_id = t.owner_id AND source_index.workspace_id = t.workspace_id
      AND source_index.note_id = t.source_note_id JOIN notes source_note ON source_note.id = t.source_note_id
      AND source_note.owner_id = t.owner_id AND source_note.workspace_id = t.workspace_id
      AND source_note.version = source_index.indexed_version
      WHERE t.owner_id = ? AND t.workspace_id = ?
      AND (SELECT count(*) FROM note_hashtag_names candidates JOIN notes target_note
        ON target_note.id = candidates.note_id AND target_note.owner_id = candidates.owner_id
        AND target_note.workspace_id = candidates.workspace_id JOIN note_hashtag_index target_index
        ON target_index.owner_id = target_note.owner_id AND target_index.workspace_id = target_note.workspace_id
        AND target_index.note_id = target_note.id AND target_index.indexed_version = target_note.version
        WHERE candidates.owner_id = t.owner_id AND candidates.workspace_id = t.workspace_id AND candidates.key = t.key) != 1
      AND NOT EXISTS (SELECT 1 FROM tag_names names JOIN tag_pages pages ON pages.id = names.tag_id
        AND pages.owner_id = names.owner_id AND pages.workspace_id = names.workspace_id AND pages.status = 'active'
        WHERE names.owner_id = t.owner_id AND names.workspace_id = t.workspace_id AND names.key = t.key))`)
    .bind(scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id).run();
  return Number(result.meta.changes ?? 0) === 1;
}
