import { describe, expect, it } from "vitest";
import { nativeWikiBacklinks, type NativeWikiNote } from "./native-wiki";

const note = (id: string, path: string, title: string, body: string): NativeWikiNote => ({ id, path, title, body });

describe("native Wiki backlinks", () => {
  it("resolves titles, paths, and frontmatter aliases with the shared parser", () => {
    const notes = [
      note("target", "guides/Target.md", "Target", "---\naliases: [Old Target]\n---\n"),
      note("source", "notes/Source.md", "Source", "[[Target]] [[guides/Target.md]] [[Old Target]] [[Missing]]")
    ];

    expect(nativeWikiBacklinks(notes, "target")).toEqual({
      status: "ready",
      backlinks: [{ id: "source", path: "notes/Source.md", title: "Source" }]
    });
  });

  it("does not count ambiguous title links as backlinks", () => {
    const notes = [
      note("target", "one/Target.md", "Target", ""),
      note("other", "two/Target.md", "Target", ""),
      note("source", "Source.md", "Source", "[[Target]]")
    ];

    expect(nativeWikiBacklinks(notes, "target")).toEqual({ status: "ready", backlinks: [] });
  });

  it("rejects snapshots outside the established bounds and missing targets", () => {
    const oversized = Array.from({ length: 501 }, (_, index) => note(String(index), `${index}.md`, String(index), ""));
    expect(nativeWikiBacklinks(oversized, "0")).toEqual({ status: "limit" });
    expect(nativeWikiBacklinks([], "missing")).toEqual({ status: "changed" });
  });
});
