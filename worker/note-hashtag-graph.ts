export type HashtagGraphScope = { owner_id: string; workspace_id: string };
export type HashtagGraphSeed = { id: string };
export type HashtagGraphNeighbor = { id: string; path: string; title: string; targetId: string; targetName: string; label: string };

function placeholders(count: number) {
  return Array.from({ length: count }, () => "?").join(",");
}

function effectiveTargetCtes() {
  return `WITH current_tokens AS (
      SELECT t.source_note_id, t.key, t.label FROM note_hashtag_tokens t
      JOIN note_hashtag_index i ON i.owner_id = t.owner_id AND i.workspace_id = t.workspace_id
        AND i.note_id = t.source_note_id
      JOIN notes source ON source.id = t.source_note_id AND source.owner_id = t.owner_id
        AND source.workspace_id = t.workspace_id AND source.version = i.indexed_version
      WHERE t.owner_id = ? AND t.workspace_id = ?
    ), candidate_counts AS (
      SELECT h.key, min(h.note_id) AS note_id, count(*) AS candidate_count, max(n.title) AS target_name FROM note_hashtag_names h
      JOIN notes n ON n.id = h.note_id AND n.owner_id = h.owner_id AND n.workspace_id = h.workspace_id
      JOIN note_hashtag_index i ON i.owner_id = n.owner_id AND i.workspace_id = n.workspace_id
        AND i.note_id = n.id AND i.indexed_version = n.version
      WHERE h.owner_id = ? AND h.workspace_id = ? GROUP BY h.key
    ), effective_targets AS (
      SELECT token.source_note_id,
        CASE WHEN candidate.candidate_count = 1 THEN 'note:' || candidate.note_id
          WHEN page.status = 'active' THEN 'tag:' || name.tag_id ELSE NULL END AS target_id,
        CASE WHEN candidate.candidate_count = 1 THEN candidate.target_name ELSE primary_name.label END AS target_name,
        CASE WHEN candidate.candidate_count = 1 THEN token.label ELSE primary_name.label END AS label,
        CASE WHEN candidate.candidate_count = 1 THEN candidate.note_id ELSE NULL END AS target_note_id
      FROM current_tokens token
      LEFT JOIN candidate_counts candidate ON candidate.key = token.key
      LEFT JOIN tag_names name ON coalesce(candidate.candidate_count, 0) != 1 AND name.owner_id = ?
        AND name.workspace_id = ? AND name.key = token.key
      LEFT JOIN tag_pages page ON page.id = name.tag_id AND page.owner_id = name.owner_id
        AND page.workspace_id = name.workspace_id
      LEFT JOIN tag_names primary_name ON primary_name.owner_id = name.owner_id
        AND primary_name.workspace_id = name.workspace_id AND primary_name.tag_id = name.tag_id
        AND primary_name.is_primary = 1
    )`;
}

export async function loadNoteHashtagGraphNeighbors(
  db: D1Database, scope: HashtagGraphScope, seeds: readonly HashtagGraphSeed[], limit = 120
) {
  if (!seeds.length) return [] as HashtagGraphNeighbor[];
  const ids = [...new Set(seeds.map(({ id }) => id))];
  const sql = `${effectiveTargetCtes()}
    SELECT DISTINCT n.id, n.path, n.title, shared.target_id AS targetId, shared.target_name AS targetName, shared.label
    FROM effective_targets seed
    JOIN effective_targets shared ON shared.target_id = seed.target_id
      AND shared.source_note_id != seed.source_note_id
    JOIN notes n ON n.id = shared.source_note_id AND n.owner_id = ? AND n.workspace_id = ?
    JOIN note_hashtag_index current ON current.owner_id = n.owner_id AND current.workspace_id = n.workspace_id
      AND current.note_id = n.id AND current.indexed_version = n.version
    WHERE seed.source_note_id IN (${placeholders(ids.length)}) AND shared.source_note_id NOT IN (${placeholders(ids.length)})
      AND seed.target_id IS NOT NULL ORDER BY n.updated_at DESC, n.id LIMIT ?`;
  const result = await db.prepare(sql).bind(scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id,
    scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id, ...ids, ...ids,
    Math.max(1, Math.min(500, limit))).all<HashtagGraphNeighbor>();
  return result.results;
}

export async function loadNoteHashtagTargetsForNote(db: D1Database, scope: HashtagGraphScope, noteId: string) {
  const sql = `${effectiveTargetCtes()}
    SELECT target_id AS targetId, label, target_note_id AS noteId, target_note.title AS targetTitle FROM effective_targets
    LEFT JOIN notes target_note ON target_note.id = target_note_id AND target_note.owner_id = ? AND target_note.workspace_id = ?
    WHERE source_note_id = ? AND target_id IS NOT NULL ORDER BY target_id, label`;
  const result = await db.prepare(sql).bind(scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id,
    scope.owner_id, scope.workspace_id, scope.owner_id, scope.workspace_id, noteId).all<{
      targetId: string; label: string; noteId: string | null; targetTitle: string | null;
    }>();
  const targets = new Map<string, { targetId: string; noteId: string | null; targetTitle: string | null; labels: Set<string> }>();
  for (const row of result.results) {
    const target = targets.get(row.targetId) ?? { targetId: row.targetId, noteId: row.noteId, targetTitle: row.targetTitle, labels: new Set<string>() };
    target.labels.add(row.label);
    targets.set(row.targetId, target);
  }
  return [...targets.values()].map(({ targetId, noteId, targetTitle, labels }) => ({ targetId, noteId, targetTitle, labels: [...labels] }));
}
