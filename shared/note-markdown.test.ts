import { describe, expect, it } from "vitest";
import { buildNoteIndex, parseNoteMarkdown } from "./note-markdown";

describe("note Markdown", () => {
  it("tracks source offsets and first spellings, ignoring non-body Markdown contexts", () => {
    const body = ["---", "topic: '#meta'", "---", "", "# heading", "`#inline [[Inline]]` \\#escaped \\[[Escaped]]",
      "```md", "#fenced [[Fenced]]", "```", "", "    #indented [[Indented]]", "", "[text #label](https://example.org/#destination)",
      "", "[#ref]: /#reference", "", "😀 (#Research) #research #Cafe\u0301 #CAFÉ [[A/Plan.md#part|title #not-a-tag]]"].join("\r\n");
    const { tags, links } = parseNoteMarkdown(body);
    expect(tags.map(({ key, label, start, end }) => [key, label, body.slice(start, end)])).toEqual([
      ["label", "label", "#label"], ["research", "Research", "#Research"], ["café", "Cafe\u0301", "#Cafe\u0301"]
    ]);
    expect(links.map(({ target, label, start, end }) => [target, label, body.slice(start, end)])).toEqual([
      ["A/Plan.md", "title #not-a-tag", "[[A/Plan.md#part|title #not-a-tag]]"]
    ]);
  });

  it("treats GFM table wiki labels and URL-shaped targets as wiki text", () => {
    const body = "| Name | Note |\n| --- | --- |\n| [[www.example.com|Example]] | `[[No]]` |\n\n![[Unsupported embed]]";
    expect(parseNoteMarkdown(body).links).toMatchObject([{ target: "www.example.com", label: "Example" }]);
  });

  it("accepts only a YAML sequence of usable aliases and does not expand references or custom types", () => {
    const body = "---\naliases: [ Old, old, Café, Cafe\u0301, '', A/Plan, Plan.md, 123, true, 'A#B' ]\n---\n[[Old]]";
    const parsed = parseNoteMarkdown(body);
    expect(parsed.aliases).toEqual(["Old", "Café"]);
    expect(body.slice(parsed.contentStart)).toBe("[[Old]]");
    expect(parseNoteMarkdown("---\naliases: Old\n---\n").aliases).toEqual([]);
    for (const input of ["aliases: [", "name: &base Old\naliases: [*base]", "aliases: [!custom Old]"]) {
      expect(parseNoteMarkdown(`---\n${input}\n---\n#body`)).toMatchObject({ aliases: [], metadataError: true, contentStart: 0, tags: [{ key: "body" }] });
    }
    expect(parseNoteMarkdown("alias:: Old\n---\n#tag").aliases).toEqual([]);
  });
});

describe("wiki resolution", () => {
  const a = { id: "a", path: "A/Plan.md", title: "Plan", body: "---\naliases: [Old, Namesake]\n---" };
  const b = { id: "b", path: "B/Plan.md", title: "Plan", body: "---\naliases: [OLD]\n---" };
  const c = { id: "c", path: "Namesake.md", title: "Namesake", body: "" };

  it("uses path without fallback, then titles before aliases, and reports ties", () => {
    const { resolve } = buildNoteIndex([a, b, c]);
    for (const target of ["A/Plan", " A\\plan.MD "]) expect(resolve(target)).toEqual({ status: "resolved", note: a });
    expect(resolve("Plan")).toEqual({ status: "ambiguous", candidates: [a, b] });
    expect(resolve("Old")).toEqual({ status: "ambiguous", candidates: [a, b] });
    expect(resolve("Namesake")).toEqual({ status: "resolved", note: c });
    expect(resolve("Plan.md")).toEqual({ status: "missing", path: "Plan.md" });
    expect(resolve("bogus/Namesake.md")).toEqual({ status: "missing", path: "bogus/Namesake.md" });
  });

  it("treats percent text literally, normalizes Unicode, and rejects invalid paths", () => {
    const percent = { id: "p", title: "Café%2FTest", path: "Café%2FTest.md", body: "" };
    const { resolve } = buildNoteIndex([a, percent]);
    expect(resolve("OLD")).toEqual({ status: "resolved", note: a });
    expect(resolve("Cafe\u0301%2fTEST")).toEqual({ status: "resolved", note: percent });
    for (const target of ["", "../Plan", "A//Plan", "A/.Plan", "A/..", "https://example.org", "Plan#heading"]) {
      expect(resolve(target)).toEqual({ status: "invalid" });
    }
  });
});
