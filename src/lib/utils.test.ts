import { describe, expect, it } from "vitest";
import { decodeWikiTarget, filterNotes, formatMessageTime, wikiMarkdown } from "./utils";
import { safeMarkdownUrl } from "../ui/markdown-url";
import { normalizeWikiTarget } from "../../shared/note-markdown";

describe("Wiki link targets", () => {
  it("converts aliases, paths, extensions, and anchors safely", () => {
    expect(wikiMarkdown("[[guide.md#setup|設定]]")).toBe("[設定](wiki:guide.md)");
    expect(wikiMarkdown("[[100%25 (v2)]]")).toBe("[100%25 \\(v2\\)](wiki:100%2525%20%28v2%29)");
    expect(normalizeWikiTarget(decodeWikiTarget("guide%2Fsetup.md")!)).toEqual({
      kind: "path", path: "guide/setup.md", key: "guide/setup.md"
    });
  });

  it("rejects malformed encodings and unsafe paths", () => {
    expect(decodeWikiTarget("%E0%A4%A")).toBeNull();
    expect(normalizeWikiTarget(decodeWikiTarget("..%2Fsecret")!)).toBeNull();
    expect(normalizeWikiTarget(decodeWikiTarget("javascript%3Aalert%281%29")!)).toBeNull();
    expect(decodeWikiTarget("..%252Fsecret")).toBe("..%2Fsecret");
  });

  it("allows only normalized wiki links beyond React Markdown's safe URL handling", () => {
    expect(safeMarkdownUrl("wiki:guide.md")).toBe("wiki:guide.md");
    expect(safeMarkdownUrl("wiki:bad%2")).toBe("");
    expect(safeMarkdownUrl("javascript:alert(1)")).toBe("");
    expect(safeMarkdownUrl("https://example.com")).toBe("https://example.com");
  });

  it("leaves code and escaped wiki syntax untouched and hides valid metadata", () => {
    const body = "---\naliases: [Old]\n---\n`[[Plan]]` \\[[Plan]] [[Plan|www.example.com]]";
    expect(wikiMarkdown(body)).toBe("`[[Plan]]` \\[[Plan]] [www.example.com](wiki:Plan)");
    expect(wikiMarkdown("---\naliases: [\n---\n")).toContain("aliases: [");
  });
});

describe("sidebar note filters", () => {
  const notes = ["#研究", "#研究室", "研究", "`#研究`", "\\#研究", "---\ntopic: '#研究'\n---\n", "#Research", "#research"].map((body) => ({
    path: "Example.md", title: "Example", body
  }));

  it("matches only complete, normalized body tags, with unchanged keyword and clear behavior", () => {
    expect(filterNotes(notes, " #研究 ")).toEqual([notes[0]]);
    expect(filterNotes(notes, "#RESEARCH")).toEqual(notes.slice(-2));
    expect(filterNotes(notes, "研究")).toEqual(notes.slice(0, -2));
    expect(filterNotes(notes, "example")).toEqual(notes);
    expect(filterNotes(notes, " ")).toBe(notes);
  });
});

describe("message timestamps", () => {
  it("interprets SQLite UTC timestamps as UTC before local formatting", () => {
    expect(formatMessageTime("2026-01-02 03:04:05")).toBe(formatMessageTime("2026-01-02T03:04:05Z"));
  });
});
