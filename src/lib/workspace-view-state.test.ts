import { beforeEach, describe, expect, it, vi } from "vitest";
import { readWorkspaceViewState, writeWorkspaceViewState } from "./workspace-view-state";

describe("workspace view state", () => {
  const values = new Map<string, string>();

  beforeEach(() => {
    values.clear();
    vi.stubGlobal("window", { sessionStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); }
    } });
  });

  it("restores validated state only for its cache scope and workspace", () => {
    const state = readWorkspaceViewState("account-a", "workspace-a");
    state.noteId = "note-a";
    state.conversationId = "conversation-a";
    state.mobilePanel = "chat";
    state.editorMode = "split";
    state.tagTab = "tags";
    state.collapsedFolders = ["Research"];
    state.scroll = { files: { top: 150 }, "chat:conversation-a": { top: 80, bottom: false, anchorId: "message-a", anchorOffset: 12 } };
    writeWorkspaceViewState(state);

    expect(readWorkspaceViewState("account-a", "workspace-a")).toEqual(state);
    expect(readWorkspaceViewState("account-b", "workspace-a").noteId).toBe("");
    expect(readWorkspaceViewState("account-a", "workspace-b").noteId).toBe("");
  });

  it("drops invalid fields and tolerates corrupt or unavailable storage", () => {
    values.set("impeller.workspace-view.v1:scope:workspace", JSON.stringify({
      version: 1, cacheScope: "scope", workspaceId: "workspace", noteId: { invalid: true },
      conversationId: "", mobilePanel: "unknown", editorMode: "unknown", tagTab: "unknown",
      collapsedFolders: ["ok", 4], scroll: { good: { top: 10 }, bad: { top: -1 } }
    }));
    expect(readWorkspaceViewState("scope", "workspace")).toMatchObject({ noteId: "", mobilePanel: "edit",
      editorMode: "preview", tagTab: "notes", collapsedFolders: ["ok"], scroll: { good: { top: 10 } } });
    values.set("impeller.workspace-view.v1:scope:broken", "{");
    expect(readWorkspaceViewState("scope", "broken").workspaceId).toBe("broken");
    vi.stubGlobal("window", { get sessionStorage(): never { throw new Error("Storage disabled"); } });
    expect(readWorkspaceViewState("scope", "disabled").workspaceId).toBe("disabled");
    expect(() => writeWorkspaceViewState(readWorkspaceViewState("scope", "disabled"))).not.toThrow();
  });
});
