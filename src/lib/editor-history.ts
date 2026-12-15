import type { EditorSelection } from "./editor-commands";

export type EditorHistoryEntry = { value: string; selection?: EditorSelection };
type HistoryKind = "input" | "command" | "composition" | "history" | "canonical";

const MAX_HISTORY = 100;
const INPUT_MERGE_MS = 750;

function cloneEntry(entry: EditorHistoryEntry): EditorHistoryEntry {
  return entry.selection ? {
    value: entry.value,
    selection: { start: entry.selection.start, end: entry.selection.end, direction: entry.selection.direction }
  } : { value: entry.value };
}

export class EditorHistory {
  private noteId = "";
  private entries: EditorHistoryEntry[] = [];
  private index = -1;
  private lastKind: HistoryKind = "history";
  private lastInputAt = 0;
  private composing = false;
  private composition: EditorHistoryEntry | null = null;

  get canUndo() { return this.index > 0; }
  get canRedo() { return this.index >= 0 && this.index < this.entries.length - 1; }

  reset(noteId: string, value: string, selection: EditorSelection = { start: 0, end: 0, direction: "none" }) {
    this.noteId = noteId;
    this.entries = [{ value, selection }];
    this.index = 0;
    this.lastKind = "history";
    this.lastInputAt = 0;
    this.composing = false;
    this.composition = null;
  }

  record(noteId: string, value: string, selection?: EditorSelection, kind: "input" | "command" = "input", now = Date.now()) {
    if (noteId !== this.noteId || this.index < 0) this.reset(noteId, value, selection);
    if (this.composing && kind === "input") {
      this.composition = { value, selection };
      return;
    }
    if (this.composing) this.endComposition(noteId, this.composition?.value ?? this.current().value, this.composition?.selection, now);

    const current = this.current();
    if (current.value === value) {
      current.selection = selection ?? current.selection;
      if (kind === "command") this.lastKind = "command";
      return;
    }
    const canMerge = kind === "input" && this.lastKind === "input" && now - this.lastInputAt <= INPUT_MERGE_MS
      && this.index === this.entries.length - 1;
    if (canMerge) this.entries[this.index] = { value, selection };
    else this.push({ value, selection });
    this.lastKind = kind;
    this.lastInputAt = now;
  }

  beginComposition(noteId: string, value: string, selection?: EditorSelection) {
    if (noteId !== this.noteId || this.index < 0) this.reset(noteId, value, selection);
    if (this.composing) return;
    this.composing = true;
    this.composition = { value, selection };
  }

  endComposition(noteId: string, value: string, selection?: EditorSelection, now = Date.now()) {
    if (noteId !== this.noteId || this.index < 0) this.reset(noteId, value, selection);
    const current = this.current();
    const changed = value !== current.value;
    this.composing = false;
    this.composition = null;
    if (changed) {
      this.push({ value, selection });
      this.lastKind = "composition";
      this.lastInputAt = now;
    } else if (selection) current.selection = selection;
  }

  updateSelection(noteId: string, selection: EditorSelection) {
    if (noteId === this.noteId && this.index >= 0) this.current().selection = selection;
  }

  syncCurrent(noteId: string, value: string) {
    if (noteId !== this.noteId || this.index < 0) return;
    this.current().value = value;
    this.lastKind = "canonical";
  }

  undo(noteId: string) {
    if (this.composing) this.endComposition(noteId, this.composition?.value ?? this.current().value, this.composition?.selection);
    if (noteId !== this.noteId || !this.canUndo) return null;
    this.index--;
    this.lastKind = "history";
    return cloneEntry(this.current());
  }

  redo(noteId: string) {
    if (this.composing) this.endComposition(noteId, this.composition?.value ?? this.current().value, this.composition?.selection);
    if (noteId !== this.noteId || !this.canRedo) return null;
    this.index++;
    this.lastKind = "history";
    return cloneEntry(this.current());
  }

  private current() { return this.entries[this.index]!; }

  private push(entry: EditorHistoryEntry) {
    this.entries.splice(this.index + 1);
    this.entries.push(entry);
    this.index = this.entries.length - 1;
    if (this.entries.length > MAX_HISTORY) {
      this.entries.shift();
      this.index--;
    }
  }
}
