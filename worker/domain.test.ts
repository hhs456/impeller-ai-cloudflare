import pathCases from "../shared/note-paths.json";
import { describe, expect, it } from "vitest";
import { extractTags, extractWikiLinks, findMentionedNotes, normalizeNotePath, prioritizeNoteSources, resolveProposalWebEnabled, splitIntoChunks } from "./domain";

describe("note paths", () => {
  it("matches native input boundaries", () => {
    for (const [input, expected] of pathCases) {
      expect(normalizeNotePath(input!), input ?? "").toBe(expected);
    }
  });

  it("normalizes separators but rejects traversal and non-markdown files", () => {
    expect(normalizeNotePath("pages\\開發.md")).toBe("pages/開發.md");
    expect(normalizeNotePath("../secrets.md")).toBeNull();
    expect(normalizeNotePath("/absolute.md")).toBeNull();
    expect(normalizeNotePath("image.png")).toBeNull();
  });
});

describe("markdown indexing helpers", () => {
  it("extracts unique wiki links with aliases and headings", () => {
    expect(extractWikiLinks("[[首頁]] [[guide.md#setup|設定]] [[首頁]]")).toEqual(["首頁", "guide"]);
  });

  it("finds explicit note titles and paths mentioned in chat text", () => {
    const notes = [
      { id: "one", title: "Project Atlas", path: "research/atlas.md" },
      { id: "two", title: "Design", path: "docs/design.md" },
      { id: "short", title: "AI", path: "AI.md" }
    ];
    expect(findMentionedNotes(notes, "請參考 Project Atlas 與 docs/design.md 的正文").map((note) => note.id))
      .toEqual(["two", "one"]);
    expect(findMentionedNotes(notes, "請看 [[AI|人工智慧]]").map((note) => note.id)).toEqual(["short"]);
  });

  it("keeps forward and backlink notes available as citation sources", () => {
    const sources = prioritizeNoteSources([
      [{ noteId: "mentioned", relation: "直接提及" }],
      [{ noteId: "forward", relation: "正向連結" }, { noteId: "shared", relation: "正向連結" }],
      [{ noteId: "backlink", relation: "反向連結" }, { noteId: "shared", relation: "反向連結" }],
      [{ noteId: "semantic", relation: "語意檢索" }]
    ], 10);
    expect(sources.map((source) => source.noteId)).toEqual(["mentioned", "forward", "shared", "backlink", "semantic"]);
    expect(sources.find((source) => source.noteId === "forward")?.relation).toBe("正向連結");
    expect(sources.find((source) => source.noteId === "backlink")?.relation).toBe("反向連結");
  });

  it("honors the proposal's explicit web toggle over a conversation default", () => {
    expect(resolveProposalWebEnabled(true, 0)).toBe(true);
    expect(resolveProposalWebEnabled(false, 1)).toBe(false);
    expect(resolveProposalWebEnabled(undefined, 1)).toBe(true);
    expect(resolveProposalWebEnabled(undefined, 0)).toBe(false);
  });

  it("extracts unique multilingual hashtags without treating headings as tags", () => {
    expect(extractTags("# 標題\n\n#research #研究 #research")).toEqual(["research", "研究"]);
  });

  it("splits long notes into bounded chunks", () => {
    const chunks = splitIntoChunks("a".repeat(2500), 1000);
    expect(chunks).toHaveLength(3);
    expect(chunks.every((chunk) => chunk.length <= 1000)).toBe(true);
  });

  it("keeps surrogate pairs intact when splitting long Unicode text", () => {
    const text = `${"a".repeat(1199)}😀b`;
    const chunks = splitIntoChunks(text);
    expect(chunks.join("")).toBe(text);
    expect(chunks).toEqual(["a".repeat(1199), "😀b"]);
    expect(chunks.every((chunk) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(chunk))).toBe(true);
  });
});
