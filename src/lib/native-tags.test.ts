import { describe, expect, it } from "vitest";
import { buildNativeTagIndexPayload } from "./native-tags";

describe("native tag index payload", () => {
  it("uses shared Markdown hashtag parsing and groups repeated keys", () => {
    expect(buildNativeTagIndexPayload([
      { id: "note-1", version: 3, title: "Rust", path: "notes/Rust.md", body: "#Rust #rust\n\n`#inline`\n\n```md\n#code\n```\n#資料 #e\u0301" }
    ])).toEqual({ notes: [{
      id: "note-1",
      version: 3,
      names: [{ key: "rust", label: "Rust" }],
      tags: [
        { key: "rust", label: "Rust", occurrences: 2 },
        { key: "資料", label: "資料", occurrences: 1 },
        { key: "é", label: "e\u0301", occurrences: 1 }
      ]
    }], tagPages: [] });
  });
});
