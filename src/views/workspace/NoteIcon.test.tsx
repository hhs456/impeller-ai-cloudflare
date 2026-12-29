import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { NoteIcon } from "./NoteIcon";

it("marks pending and failed native notes without marking ready notes", () => {
  vi.stubEnv("MODE", "native");
  try {
    const render = (status: string) => renderToStaticMarkup(<NoteIcon status={status} />);
    expect(render("pending")).toContain('aria-label="尚未建立語意索引"');
    expect(render("failed")).toContain("is-failed");
    expect(render("ready")).not.toContain("tree-index-icon");
  } finally { vi.unstubAllEnvs(); }
});
