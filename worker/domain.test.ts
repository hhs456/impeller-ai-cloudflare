import { describe, expect, it } from "vitest";
import { extractTags, extractWikiLinks, normalizeNotePath, splitIntoChunks } from "./domain";

describe("note paths", () => {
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

  it("extracts unique multilingual hashtags without treating headings as tags", () => {
    expect(extractTags("# 標題\n\n#research #研究 #research")).toEqual(["research", "研究"]);
  });

  it("splits long notes into bounded chunks", () => {
    const chunks = splitIntoChunks("a".repeat(2500), 1000);
    expect(chunks).toHaveLength(3);
    expect(chunks.every((chunk) => chunk.length <= 1000)).toBe(true);
  });
});
