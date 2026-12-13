import { noteTagKey } from "../shared/note-markdown";
import { getNoteHashtagIndexState, type NoteHashtagScope } from "./note-hashtag-index";

type IndexStatus = "pending" | "ready" | "failed";
type TargetIndex = { status: Exclude<IndexStatus, "ready">; indexed: number; total: number };

export type NoteHashtagTarget =
  | { type: "note"; id: string; name: string; path: string; keys: string[]; use_count: number }
  | { type: "tag"; id: string; name: string; keys: string[]; use_count: number }
  | { type: "missing"; key: string; keys: string[]; use_count: number };

export type NoteHashtagTargetQueryResult =
  | { status: "pending" | "failed"; index: TargetIndex }
  | { status: "ready"; targets: NoteHashtagTarget[]; total: number; limit: number; offset: number };

export type NoteHashtagTargetResolution =
  | { status: "pending" | "failed"; index: TargetIndex }
  | { status: "ready"; target: { type: "note"; id: string; name: string; path: string; key: string } }
  | { status: "ready"; target: { type: "ambiguous"; candidates: Array<{ id: string; path: string; title: string }>; key: string } }
  | { status: "ready"; target: { type: "tag"; id: string; name: string; key: string } }
  | { status: "ready"; target: { type: "missing"; key: string } };

export type NoteHashtagSource = { id: string; title: string; path: string; version: number; matched_labels: string; occurrences: number };
export type NoteHashtagSourcesResult =
  | { status: "pending" | "failed"; index: TargetIndex }
  | { status: "ready"; sources: NoteHashtagSource[]; total: number; limit: number; offset: number };

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

function pageOptions(limit = DEFAULT_PAGE_SIZE, offset = 0) {
  return {
    limit: Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(limit) || DEFAULT_PAGE_SIZE)),
    offset: Math.max(0, Math.trunc(offset) || 0)
  };
}

async function readyIndex(db: D1Database, scope: NoteHashtagScope) {
  const index = await getNoteHashtagIndexState(db, scope);
  return index.status === "ready" ? null : { status: index.status, indexed: index.indexed, total: index.total } as TargetIndex;
}

export async function resolveNoteHashtagTarget(db: D1Database, scope: NoteHashtagScope, inputKey: string): Promise<NoteHashtagTargetResolution> {
  const unavailable = await readyIndex(db, scope);
  if (unavailable) return { status: unavailable.status, index: unavailable };

  const key = noteTagKey(inputKey);
  if (!key) return { status: "ready", target: { type: "missing", key: inputKey } };

  const candidates = await db.prepare(`SELECT names.note_id AS id, notes.title AS name, notes.path
    FROM note_hashtag_names names JOIN notes ON notes.owner_id = names.owner_id
      AND notes.workspace_id = names.workspace_id AND notes.id = names.note_id
    JOIN note_hashtag_index i ON i.owner_id = notes.owner_id AND i.workspace_id = notes.workspace_id
      AND i.note_id = notes.id AND i.indexed_version = notes.version
    WHERE names.owner_id = ? AND names.workspace_id = ? AND names.key = ? ORDER BY names.note_id`)
    .bind(scope.owner_id, scope.workspace_id, key).all<{ id: string; name: string; path: string }>();
  if (candidates.results.length === 1) {
    const candidate = candidates.results[0];
    return { status: "ready", target: { type: "note", id: candidate.id, name: candidate.name, path: candidate.path, key } };
  }
  if (candidates.results.length > 1) {
    return { status: "ready", target: { type: "ambiguous", candidates: candidates.results.map(({ id, name: title, path }) => ({ id, title, path })), key } };
  }

  const tag = await db.prepare(`SELECT names.tag_id AS id, primary_name.label AS name
    FROM tag_names names JOIN tag_pages pages ON pages.owner_id = names.owner_id
      AND pages.workspace_id = names.workspace_id AND pages.id = names.tag_id AND pages.status = 'active'
    JOIN tag_names primary_name ON primary_name.owner_id = names.owner_id AND primary_name.workspace_id = names.workspace_id
      AND primary_name.tag_id = names.tag_id AND primary_name.is_primary = 1
    WHERE names.owner_id = ? AND names.workspace_id = ? AND names.key = ?`)
    .bind(scope.owner_id, scope.workspace_id, key).first<{ id: string; name: string }>();
  return tag
    ? { status: "ready", target: { type: "tag", id: tag.id, name: tag.name, key } }
    : { status: "ready", target: { type: "missing", key } };
}

const targetsCte = `WITH token_keys AS (
    SELECT tokens.key FROM note_hashtag_tokens tokens
    JOIN note_hashtag_index source_index ON source_index.owner_id = tokens.owner_id
      AND source_index.workspace_id = tokens.workspace_id AND source_index.note_id = tokens.source_note_id
    JOIN notes source ON source.id = tokens.source_note_id AND source.owner_id = tokens.owner_id
      AND source.workspace_id = tokens.workspace_id AND source.version = source_index.indexed_version
    WHERE tokens.owner_id = ? AND tokens.workspace_id = ? GROUP BY tokens.key
  ), candidate_counts AS (
    SELECT names.key, count(*) AS candidate_count, min(names.note_id) AS candidate_note_id
    FROM note_hashtag_names names JOIN notes candidate ON candidate.owner_id = names.owner_id
      AND candidate.workspace_id = names.workspace_id AND candidate.id = names.note_id
    JOIN note_hashtag_index candidate_index ON candidate_index.owner_id = candidate.owner_id
      AND candidate_index.workspace_id = candidate.workspace_id AND candidate_index.note_id = candidate.id
      AND candidate_index.indexed_version = candidate.version
    WHERE names.owner_id = ? AND names.workspace_id = ? GROUP BY names.key
  ), resolved_keys AS (
    SELECT token_keys.key,
      CASE WHEN candidate_counts.candidate_count = 1 THEN 'note'
        WHEN tag_pages.id IS NOT NULL THEN 'tag' ELSE 'missing' END AS type,
      CASE WHEN candidate_counts.candidate_count = 1 THEN candidate_counts.candidate_note_id
        WHEN tag_pages.id IS NOT NULL THEN tag_names.tag_id ELSE token_keys.key END AS target_id,
      CASE WHEN candidate_counts.candidate_count = 1 THEN target_notes.title
        WHEN tag_pages.id IS NOT NULL THEN primary_names.label ELSE token_keys.key END AS name,
      CASE WHEN candidate_counts.candidate_count = 1 THEN target_notes.path ELSE NULL END AS path
    FROM token_keys
    LEFT JOIN candidate_counts ON candidate_counts.key = token_keys.key
    LEFT JOIN tag_names ON tag_names.owner_id = ? AND tag_names.workspace_id = ? AND tag_names.key = token_keys.key
    LEFT JOIN tag_pages ON tag_pages.owner_id = tag_names.owner_id AND tag_pages.workspace_id = tag_names.workspace_id
      AND tag_pages.id = tag_names.tag_id AND tag_pages.status = 'active'
    LEFT JOIN tag_names primary_names ON primary_names.owner_id = tag_names.owner_id
      AND primary_names.workspace_id = tag_names.workspace_id AND primary_names.tag_id = tag_names.tag_id
      AND primary_names.is_primary = 1
    LEFT JOIN notes target_notes ON target_notes.owner_id = ? AND target_notes.workspace_id = ?
      AND target_notes.id = candidate_counts.candidate_note_id AND candidate_counts.candidate_count = 1
  ), target_rows AS (
    SELECT resolved_keys.type, resolved_keys.target_id, resolved_keys.name, resolved_keys.path,
      count(DISTINCT tokens.source_note_id) AS use_count,
      json_group_array(DISTINCT resolved_keys.key) AS keys_json
    FROM resolved_keys JOIN note_hashtag_tokens tokens ON tokens.owner_id = ?
      AND tokens.workspace_id = ? AND tokens.key = resolved_keys.key
    JOIN note_hashtag_index token_index ON token_index.owner_id = tokens.owner_id
      AND token_index.workspace_id = tokens.workspace_id AND token_index.note_id = tokens.source_note_id
    JOIN notes token_source ON token_source.id = tokens.source_note_id AND token_source.owner_id = tokens.owner_id
      AND token_source.workspace_id = tokens.workspace_id AND token_source.version = token_index.indexed_version
    WHERE resolved_keys.type != 'missing'
    GROUP BY resolved_keys.type, resolved_keys.target_id, resolved_keys.name, resolved_keys.path
  )`;

function targetScopeBindings(scope: NoteHashtagScope) {
  return [
    scope.owner_id, scope.workspace_id,
    scope.owner_id, scope.workspace_id,
    scope.owner_id, scope.workspace_id,
    scope.owner_id, scope.workspace_id,
    scope.owner_id, scope.workspace_id
  ];
}

export async function listNoteHashtagTargets(
  db: D1Database,
  scope: NoteHashtagScope,
  options: { limit?: number; offset?: number; query?: string } = {}
): Promise<NoteHashtagTargetQueryResult> {
  const unavailable = await readyIndex(db, scope);
  if (unavailable) return { status: unavailable.status, index: unavailable };

  const { limit, offset } = pageOptions(options.limit, options.offset);
  const bindings = targetScopeBindings(scope);
  const query = options.query?.trim().replace(/^#/u, "") ?? "";
  const filter = query ? "WHERE lower(name) LIKE ? OR EXISTS (SELECT 1 FROM json_each(keys_json) WHERE lower(value) LIKE ?)" : "";
  const filterBindings = query ? [`%${query.normalize("NFC").toLowerCase()}%`, `%${query.normalize("NFC").toLowerCase()}%`] : [];
  const totalRow = await db.prepare(`${targetsCte} SELECT count(*) AS total FROM target_rows ${filter}`)
    .bind(...bindings, ...filterBindings).first<{ total: number }>();
  const page = await db.prepare(`${targetsCte} SELECT type, target_id, name, path, use_count, keys_json
    FROM target_rows ${filter} ORDER BY name COLLATE NOCASE, type, target_id LIMIT ? OFFSET ?`)
    .bind(...bindings, ...filterBindings, limit, offset).all<{
      type: "note" | "tag" | "missing";
      target_id: string;
      name: string;
      path: string | null;
      use_count: number;
      keys_json: string;
    }>();
  const targets = page.results.map((row): NoteHashtagTarget => {
    const keys = (JSON.parse(row.keys_json) as string[]).sort();
    if (row.type === "missing") return { type: "missing", key: row.target_id, keys, use_count: Number(row.use_count) };
    return row.type === "note"
      ? { type: "note", id: row.target_id, name: row.name, path: row.path ?? "", keys, use_count: Number(row.use_count) }
      : { type: "tag", id: row.target_id, name: row.name, keys, use_count: Number(row.use_count) };
  });
  return { status: "ready", targets, total: Number(totalRow?.total ?? 0), limit, offset };
}

export async function listNoteHashtagSources(
  db: D1Database,
  scope: NoteHashtagScope,
  targetNoteId: string,
  options: { limit?: number; offset?: number } = {}
): Promise<NoteHashtagSourcesResult> {
  const unavailable = await readyIndex(db, scope);
  if (unavailable) return { status: unavailable.status, index: unavailable };

  const { limit, offset } = pageOptions(options.limit, options.offset);
  const cte = `WITH eligible_keys AS (
      SELECT target_names.key FROM note_hashtag_names target_names INDEXED BY idx_note_hashtag_names_note
      JOIN notes target ON target.owner_id = target_names.owner_id AND target.workspace_id = target_names.workspace_id
        AND target.id = target_names.note_id
      JOIN note_hashtag_index target_index ON target_index.owner_id = target.owner_id
        AND target_index.workspace_id = target.workspace_id AND target_index.note_id = target.id
        AND target_index.indexed_version = target.version
      WHERE target_names.owner_id = ? AND target_names.workspace_id = ? AND target_names.note_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM note_hashtag_names other_names
          WHERE other_names.owner_id = target_names.owner_id AND other_names.workspace_id = target_names.workspace_id
            AND other_names.key = target_names.key AND other_names.note_id != target_names.note_id
        )
    ), eligible_sources AS (
      SELECT tokens.source_note_id, json_group_array(DISTINCT tokens.label) AS matched_labels_json,
        sum(tokens.occurrences) AS occurrences FROM eligible_keys
      JOIN note_hashtag_tokens tokens INDEXED BY idx_note_hashtag_tokens_key
        ON tokens.owner_id = ? AND tokens.workspace_id = ? AND tokens.key = eligible_keys.key
      JOIN note_hashtag_index source_index ON source_index.owner_id = tokens.owner_id
        AND source_index.workspace_id = tokens.workspace_id AND source_index.note_id = tokens.source_note_id
      JOIN notes source ON source.id = tokens.source_note_id AND source.owner_id = tokens.owner_id
        AND source.workspace_id = tokens.workspace_id AND source.version = source_index.indexed_version
      GROUP BY tokens.source_note_id
    )`;
  const scopeBindings = [scope.owner_id, scope.workspace_id, targetNoteId, scope.owner_id, scope.workspace_id];
  const count = await db.prepare(`${cte} SELECT count(*) AS total FROM eligible_sources`)
    .bind(...scopeBindings).first<{ total: number }>();
  const result = await db.prepare(`${cte} SELECT notes.id, notes.title, notes.path, notes.version,
      eligible_sources.matched_labels_json, eligible_sources.occurrences
    FROM eligible_sources JOIN notes ON notes.owner_id = ? AND notes.workspace_id = ? AND notes.id = eligible_sources.source_note_id
    ORDER BY notes.title COLLATE NOCASE, notes.id LIMIT ? OFFSET ?`)
    .bind(...scopeBindings, scope.owner_id, scope.workspace_id, limit, offset)
    .all<Omit<NoteHashtagSource, "matched_labels"> & { matched_labels_json: string }>();
  return { status: "ready", sources: result.results.map(({ matched_labels_json, ...note }) => ({
    ...note, matched_labels: (JSON.parse(matched_labels_json) as string[]).join(", ")
  })), total: Number(count?.total ?? 0), limit, offset };
}

export async function listNoteHashtagTagSources(
  db: D1Database,
  scope: NoteHashtagScope,
  tagId: string,
  options: { limit?: number; offset?: number } = {}
): Promise<NoteHashtagSourcesResult> {
  const unavailable = await readyIndex(db, scope);
  if (unavailable) return { status: unavailable.status, index: unavailable };
  const { limit, offset } = pageOptions(options.limit, options.offset);
  const cte = `WITH eligible_keys AS (
      SELECT DISTINCT token.key FROM note_hashtag_tokens token
      JOIN note_hashtag_index source_index ON source_index.owner_id = token.owner_id
        AND source_index.workspace_id = token.workspace_id AND source_index.note_id = token.source_note_id
      JOIN notes source ON source.id = token.source_note_id AND source.owner_id = token.owner_id
        AND source.workspace_id = token.workspace_id AND source.version = source_index.indexed_version
      JOIN tag_names names ON names.owner_id = token.owner_id AND names.workspace_id = token.workspace_id
        AND names.key = token.key AND names.tag_id = ?
      JOIN tag_pages pages ON pages.id = names.tag_id AND pages.owner_id = names.owner_id
        AND pages.workspace_id = names.workspace_id AND pages.status = 'active'
      WHERE token.owner_id = ? AND token.workspace_id = ?
        AND (SELECT count(*) FROM note_hashtag_names candidates JOIN notes target
          ON target.id = candidates.note_id AND target.owner_id = candidates.owner_id
          AND target.workspace_id = candidates.workspace_id JOIN note_hashtag_index target_index
          ON target_index.owner_id = target.owner_id AND target_index.workspace_id = target.workspace_id
          AND target_index.note_id = target.id AND target_index.indexed_version = target.version
          WHERE candidates.owner_id = token.owner_id AND candidates.workspace_id = token.workspace_id
            AND candidates.key = token.key) != 1
    ), eligible_sources AS (
      SELECT tokens.source_note_id, json_group_array(DISTINCT tokens.label) AS matched_labels_json,
        sum(tokens.occurrences) AS occurrences FROM eligible_keys
      JOIN note_hashtag_tokens tokens INDEXED BY idx_note_hashtag_tokens_key
        ON tokens.owner_id = ? AND tokens.workspace_id = ? AND tokens.key = eligible_keys.key
      JOIN note_hashtag_index source_index ON source_index.owner_id = tokens.owner_id
        AND source_index.workspace_id = tokens.workspace_id AND source_index.note_id = tokens.source_note_id
      JOIN notes source ON source.id = tokens.source_note_id AND source.owner_id = tokens.owner_id
        AND source.workspace_id = tokens.workspace_id AND source.version = source_index.indexed_version
      GROUP BY tokens.source_note_id
    )`;
  const base = [tagId, scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id];
  const count = await db.prepare(`${cte} SELECT count(*) AS total FROM eligible_sources`)
    .bind(...base).first<{ total: number }>();
  const result = await db.prepare(`${cte} SELECT notes.id, notes.title, notes.path, notes.version,
      eligible_sources.matched_labels_json, eligible_sources.occurrences
    FROM eligible_sources JOIN notes ON notes.id = eligible_sources.source_note_id
      AND notes.owner_id = ? AND notes.workspace_id = ? ORDER BY notes.title COLLATE NOCASE, notes.id LIMIT ? OFFSET ?`)
    .bind(...base, scope.owner_id, scope.workspace_id, limit, offset)
    .all<Omit<NoteHashtagSource, "matched_labels"> & { matched_labels_json: string }>();
  return { status: "ready", sources: result.results.map(({ matched_labels_json, ...note }) => ({
    ...note, matched_labels: (JSON.parse(matched_labels_json) as string[]).join(", ")
  })), total: Number(count?.total ?? 0), limit, offset };
}
