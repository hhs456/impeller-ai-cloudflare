import { expect, it } from "vitest";
import { completeNoteList, sameNoteCacheGeneration } from "./note-snapshot";

it("accepts only complete workspace lists with unique IDs", () => {
  const note = { id: "a", workspace_id: "w", path: "a.md", title: "a", body: "", version: 0, embedding_status: "idle" };
  expect(completeNoteList([note], "w")).toEqual([note]);
  expect(completeNoteList([note, note], "w")).toBeNull();
  expect(completeNoteList([note], "other")).toBeNull();
  expect(completeNoteList([{ ...note, body: undefined }], "w")).toBeNull();
});

it("requires both cache generations to be known and equal", () => {
  const generation = { scope: 1, workspace: 2 };
  expect(sameNoteCacheGeneration(generation, { ...generation })).toBe(true);
  expect(sameNoteCacheGeneration(generation, { scope: 2, workspace: 2 })).toBe(false);
  expect(sameNoteCacheGeneration(generation, { scope: 1, workspace: 3 })).toBe(false);
  expect(sameNoteCacheGeneration(null, null)).toBe(false);
});
