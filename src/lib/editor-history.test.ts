import { describe, expect, it } from "vitest";
import { EditorHistory } from "./editor-history";

describe("per-note editor history", () => {
  it("merges adjacent typing, separates commands, and supports redo", () => {
    const history = new EditorHistory();
    history.reset("note", "", { start: 0, end: 0 });
    history.record("note", "a", { start: 1, end: 1 }, "input", 1000);
    history.record("note", "ab", { start: 2, end: 2 }, "input", 1200);
    history.record("note", "**ab**", { start: 2, end: 4 }, "command", 1300);
    expect(history.canUndo).toBe(true);
    expect(history.undo("note")).toMatchObject({ value: "ab", selection: { start: 2, end: 2 } });
    expect(history.undo("note")).toMatchObject({ value: "" });
    expect(history.redo("note")).toMatchObject({ value: "ab" });
    expect(history.redo("note")).toMatchObject({ value: "**ab**", selection: { start: 2, end: 4 } });
  });

  it("records an IME composition as one history entry", () => {
    const history = new EditorHistory();
    history.reset("note", "", { start: 0, end: 0 });
    history.beginComposition("note", "", { start: 0, end: 0 });
    history.record("note", "日", { start: 1, end: 1 });
    history.record("note", "日本", { start: 2, end: 2 });
    history.endComposition("note", "日本", { start: 2, end: 2 });
    expect(history.undo("note")).toMatchObject({ value: "", selection: { start: 0, end: 0 } });
    expect(history.canUndo).toBe(false);
  });

  it("clears redo after a new edit and resets on note replacement", () => {
    const history = new EditorHistory();
    history.reset("note-a", "base");
    history.record("note-a", "edited", undefined, "command");
    history.undo("note-a");
    expect(history.canRedo).toBe(true);
    history.record("note-a", "other", undefined, "input");
    expect(history.canRedo).toBe(false);
    history.reset("note-b", "replacement");
    expect(history.canUndo).toBe(false);
    expect(history.undo("note-a")).toBeNull();
  });

  it("keeps a bounded history", () => {
    const history = new EditorHistory();
    history.reset("note", "0");
    for (let index = 1; index <= 120; index++) history.record("note", String(index), undefined, "command", index * 1000);
    let undoCount = 0;
    while (history.undo("note")) undoCount++;
    expect(undoCount).toBe(99);
  });
});
