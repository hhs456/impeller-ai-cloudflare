import { describe, expect, it } from "vitest";
import { formatMessageTime, normalizeWikiTarget, wikiMarkdown } from "./utils";
import { safeMarkdownUrl } from "../ui/markdown-url";

describe("Wiki link targets", () => {
  it("converts aliases, paths, extensions, and anchors safely", () => {
    expect(wikiMarkdown("[[guide.md#setup|設定]]")).toBe("[設定](wiki:guide.md)");
    expect(normalizeWikiTarget("guide%2Fsetup.md%23heading")).toEqual({
      target: "guide/setup", path: "guide/setup.md", title: "setup"
    });
  });

  it("rejects malformed encodings and unsafe paths", () => {
    expect(normalizeWikiTarget("%E0%A4%A")).toBeNull();
    expect(normalizeWikiTarget("..%2Fsecret")).toBeNull();
    expect(normalizeWikiTarget("javascript%3Aalert(1)")).toBeNull();
  });

  it("allows only normalized wiki links beyond React Markdown's safe URL handling", () => {
    expect(safeMarkdownUrl("wiki:guide.md")).toBe("wiki:guide.md");
    expect(safeMarkdownUrl("wiki:%2E%2E%2Fsecret.md")).toBe("");
    expect(safeMarkdownUrl("javascript:alert(1)")).toBe("");
    expect(safeMarkdownUrl("https://example.com")).toBe("https://example.com");
  });
});

describe("message timestamps", () => {
  it("interprets SQLite UTC timestamps as UTC before local formatting", () => {
    expect(formatMessageTime("2026-01-02 03:04:05")).toBe(formatMessageTime("2026-01-02T03:04:05Z"));
  });
});
