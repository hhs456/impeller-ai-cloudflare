import { beforeEach, describe, expect, it, vi } from "vitest";
import { historyWorkspaceIndex, parseWorkspacePath, workspacePath, writeWorkspacePath } from "./workspace-route";

describe("workspace routes", () => {
  beforeEach(() => {
    const location = { pathname: "/", search: "", hash: "" };
    const history = {
      state: null as unknown,
      pushState(state: unknown, _title: string, path?: string | URL | null) { this.state = state; if (path) location.pathname = String(path); },
      replaceState(state: unknown, _title: string, path?: string | URL | null) { this.state = state; if (path) location.pathname = String(path); }
    };
    vi.stubGlobal("window", { location, history });
  });

  it("accepts only the home route or one encoded workspace segment", () => {
    expect(parseWorkspacePath("/")).toEqual({ valid: true, workspaceId: null });
    expect(parseWorkspacePath("/w/workspace-1")).toEqual({ valid: true, workspaceId: "workspace-1" });
    expect(parseWorkspacePath("/w/a%2Fb")).toEqual({ valid: false });
    expect(parseWorkspacePath("/w/%zz")).toEqual({ valid: false });
    expect(parseWorkspacePath("/workspace-1")).toEqual({ valid: false });
    expect(parseWorkspacePath("/w/workspace-1/notes")).toEqual({ valid: false });
  });

  it("encodes workspace URLs and tracks history entry indexes", () => {
    expect(workspacePath(null)).toBe("/");
    expect(workspacePath("space name")).toBe("/w/space%20name");
    expect(historyWorkspaceIndex({ __impellerWorkspaceIndex: 4 })).toBe(4);
    expect(writeWorkspacePath("workspace", "replace")).toBe(0);
    expect(writeWorkspacePath("other", "push")).toBe(1);
    expect(historyWorkspaceIndex(window.history.state)).toBe(1);
  });
});
