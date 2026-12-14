import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { Note, SearchHit } from "./types";
import { searchCompleteNotes } from "./note-search";

const workspaceId = "workspace";

function note(id: string, title: string, body: string, updated_at: string, path = `${id}.md`): Note {
  return { id, workspace_id: workspaceId, path, title, body, version: 1, embedding_status: "ready", updated_at };
}

describe("local note search SQLite parity", () => {
  it.each([" needle ", "NEEDLE", "%", "_", "😀", "ä", "100%", "line\nbreak", "a".repeat(105)])(
    "matches LIKE, ordering, and excerpts for %s",
    (rawTerm) => {
      const notes = [
        note("body-match", "Ordinary", `${"x".repeat(97)}😀\nNeedle in a body ${"z".repeat(250)} % end`, "2026-12-01T10:00:00.000Z"),
        note("title-match", "NEEDLE title", "No matching body", "2026-12-01T10:00:00.000Z"),
        note("path-match", "No match", "No matching body", "2026-12-02T10:00:00.000Z", "100%_Path.md"),
        note("unicode-upper", "Ärger", "non-ascii case stays distinct", "2026-12-03T10:00:00.000Z"),
        ...Array.from({ length: 35 }, (_, index) => note(`tie-${String(index).padStart(2, "0")}`, `Item ${index}`,
          index === 34 ? "literal % and _ wildcard" : "miscellaneous", "2026-12-04T10:00:00.000Z"))
      ];
      const db = new DatabaseSync(":memory:");
      db.exec("CREATE TABLE notes (id TEXT, path TEXT, title TEXT, body TEXT, updated_at TEXT, workspace_id TEXT)");
      const insert = db.prepare("INSERT INTO notes VALUES (?, ?, ?, ?, ?, ?)");
      for (const item of notes) insert.run(item.id, item.path, item.title, item.body, item.updated_at ?? "", item.workspace_id);

      const term = rawTerm.trim().slice(0, 100);
      const rows = db.prepare(`SELECT id, path, title,
        substr(body, max(1, instr(lower(body), lower(?)) - 100), 240) AS excerpt
        FROM notes WHERE workspace_id = ? AND (title LIKE ? OR path LIKE ? OR body LIKE ?)
        ORDER BY updated_at DESC, id ASC LIMIT 30`)
        .all(term, workspaceId, `%${term}%`, `%${term}%`, `%${term}%`) as SearchHit[];

      expect(searchCompleteNotes(notes, rawTerm)).toEqual(rows);
      db.close();
    }
  );

  it("falls back to the server for strings with SQLite-ambiguous NUL or surrogate boundaries", () => {
    expect(searchCompleteNotes([note("nul", "nul", "has\0nul", "2026-12-01")], "nul")).toBeNull();
    expect(searchCompleteNotes([note("surrogate", "high\ud800", "body", "2026-12-01")], "high")).toBeNull();
    expect(searchCompleteNotes([note("body", "title", "body", "2026-12-01")], "\ud800")).toBeNull();
  });
});
