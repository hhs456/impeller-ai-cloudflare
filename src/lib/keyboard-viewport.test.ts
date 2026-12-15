import { describe, expect, it } from "vitest";
import { keyboardWorkspaceHeight } from "./keyboard-viewport";

describe("mobile keyboard viewport sizing", () => {
  it("uses VisualViewport height and offset to size the workspace", () => {
    expect(keyboardWorkspaceHeight({
      focused: true, baselineHeight: 800, viewportHeight: 420, offsetTop: 30, scale: 1, workspaceTop: 56
    })).toBe(394);
  });

  it("ignores URL-bar changes, pinch zoom, and unfocused panels", () => {
    const base = { focused: true, baselineHeight: 800, viewportHeight: 700, offsetTop: 0, scale: 1, workspaceTop: 56 };
    expect(keyboardWorkspaceHeight(base)).toBeNull();
    expect(keyboardWorkspaceHeight({ ...base, viewportHeight: 400, scale: 1.2 })).toBeNull();
    expect(keyboardWorkspaceHeight({ ...base, viewportHeight: 400, focused: false })).toBeNull();
  });
});
