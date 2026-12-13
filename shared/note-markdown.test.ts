import { describe, expect, it } from "vitest";
import { buildNoteIndex, parseNoteHashtagOccurrences, parseNoteMarkdown, parseNoteTagOccurrences, readNoteAliasDraft, readNoteAliasKeys, validateNoteAlias, writeNoteAliasDraft } from "./note-markdown";

describe("note Markdown", () => {
  it.each(["\n", "\r\n"])("returns every tag occurrence with source offsets and rewrite safety (%j)", (newline) => {
    const body = ["---", "topic: '#frontmatter'", "---", "", "#Repeat #repeat #Other",
      "[label #Linked #linked](https://example.org/#destination)", "![#Image](https://example.org/#image-url)",
      "<https://example.org/#autolink>", "https://example.org/#bare-url", "`#inline`", "```md", "#fenced", "```",
      "[[Wiki #wiki|label #wikilabel]]"].join(newline);
    const occurrences = parseNoteTagOccurrences(body);
    expect(occurrences.map(({ key, label, start, end, safeToRewrite }) => [key, label, body.slice(start, end), safeToRewrite])).toEqual([
      ["repeat", "Repeat", "#Repeat", true], ["repeat", "repeat", "#repeat", true], ["other", "Other", "#Other", true],
      ["linked", "Linked", "#Linked", false], ["linked", "linked", "#linked", false],
    ]);
    expect(parseNoteMarkdown(body).tags.map(({ label }) => label)).toEqual(["Repeat", "Other", "Linked"]);
    expect(parseNoteHashtagOccurrences(body).map(({ label }) => label)).toEqual(["Repeat", "repeat", "Other"]);
  });

  it("tracks source offsets and first spellings, ignoring non-body Markdown contexts", () => {
    const body = ["---", "topic: '#meta'", "---", "", "# heading", "`#inline [[Inline]]` \\#escaped \\[[Escaped]]",
      "```md", "#fenced [[Fenced]]", "```", "", "    #indented [[Indented]]", "", "[text #label](https://example.org/#destination)",
      "", "[#ref]: /#reference", "", "😀 (#Research) #research #Cafe\u0301 #CAFÉ [[A/Plan.md#part|title #not-a-tag]]"].join("\r\n");
    const { tags, links } = parseNoteMarkdown(body);
    expect(tags.map(({ key, label, start, end }) => [key, label, body.slice(start, end)])).toEqual([
      ["label", "label", "#label"], ["research", "Research", "#Research"], ["café", "Cafe\u0301", "#Cafe\u0301"]
    ]);
    expect(parseNoteMarkdown(body).hashtags.map(({ label }) => label)).toEqual(["Research", "Cafe\u0301"]);
    expect(links.map(({ target, label, start, end }) => [target, label, body.slice(start, end)])).toEqual([
      ["A/Plan.md", "title #not-a-tag", "[[A/Plan.md#part|title #not-a-tag]]"]
    ]);
  });

  it("treats GFM table wiki labels and URL-shaped targets as wiki text", () => {
    const body = "| Name | Note |\n| --- | --- |\n| [[www.example.com|Example]] | `[[No]]` |\n\n![[Unsupported embed]]";
    expect(parseNoteMarkdown(body).links).toMatchObject([{ target: "www.example.com", label: "Example" }]);
  });

  it("does not count hashtag-like text in links, images, HTML, or URLs", () => {
    const body = ["---", "aliases: [Target]", "---", "", "[label #linked](https://example.org/#destination)",
      "[#reference][ref]", "", "[ref]: https://example.org/#reference-destination", "![#image](https://example.org/#image-url)",
      "<span data-value=\"#attribute\">text #html</span>", "https://example.org/#url", "#visible"].join("\r\n");
    expect(parseNoteMarkdown(body).hashtags.map(({ key, label }) => [key, label])).toEqual([["visible", "visible"]]);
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

describe("note alias drafts", () => {
  it.each(["\n", "\r\n"])("creates frontmatter only on an effective edit and preserves the BOM and body (%j)", (newline) => {
    const text = ["# Heading", "", "[[Target]]", "---", "End"].join(newline);
    const body = "\uFEFF" + text;
    expect(readNoteAliasDraft(body)).toEqual({ status: "missing", rows: [] });
    expect(writeNoteAliasDraft(body, [])).toEqual({ ok: true, body });
    const next = "\uFEFF" + ["---", 'aliases: ["001", "true"]', "---", text].join(newline);
    expect(writeNoteAliasDraft(body, [" 001 ", "true"])).toEqual({ ok: true, body: next });
    expect(parseNoteMarkdown(next).aliases).toEqual(["001", "true"]);
  });

  it.each([
    ["# notes\n", "# notes\naliases: [\"New\"]\n"],
    ["other: b # keep\n# footer\n", "other: b # keep\naliases: [\"New\"]\n# footer\n"],
    ["  other: b\n", "  other: b\n  aliases: [\"New\"]\n"],
    ["{other: b} # keep\n", "{aliases: [\"New\"], other: b} # keep\n"],
    ["{}\n", "{aliases: [\"New\"]}\n"],
  ])("inserts a missing field without rewriting other metadata (%j)", (before, after) => {
    const body = `---\n${before}---`;
    expect(readNoteAliasDraft(body)).toEqual({ status: "missing", rows: [] });
    expect(writeNoteAliasDraft(body, ["New"])).toEqual({ ok: true, body: `---\n${after}---` });
  });

  it.each([
    ["aliases: null # keep\n", 'aliases: ["New"] # keep\n'],
    ["aliases: [] # keep\n", 'aliases: ["New"] # keep\n'],
    ["aliases: # keep\n", 'aliases: ["New"] # keep\n'],
    ["{aliases, other: b}\n", '{aliases: ["New"], other: b}\n'],
  ])("reads null and empty collections without rewriting on a no-op (%j)", (before, after) => {
    const body = `---\n${before}---\nBody\n`;
    expect(readNoteAliasDraft(body)).toEqual({ status: "empty", rows: [] });
    expect(writeNoteAliasDraft(body, [])).toEqual({ ok: true, body });
    expect(writeNoteAliasDraft(body, ["New"])).toEqual({ ok: true, body: `---\n${after}---\nBody\n` });
  });

  it.each(["", "  "])("edits block sequences without disturbing surrounding comments or Markdown (indent %j)", (indent) => {
    const before = ["--- ", "# top", "status: 'draft'  # don't touch", "aliases: # names"];
    const after = ["  # trailing comment", "# next", "description: |+", "  raw  text", "", "nested: {aliases: [keep]}", "---", "# Body", "---", ""];
    const source = [...before, `${indent}- First`, `${indent}- Cafe\u0301 # item`, ...after].join("\r\n");
    const expected = [...before.slice(0, -1), 'aliases: ["Cafe\u0301", "Renamed"] # names', ...after].join("\r\n");
    expect(writeNoteAliasDraft(source, ["Cafe\u0301", " Renamed "])).toEqual({ ok: true, body: expected });
    expect(readNoteAliasDraft(expected)).toEqual({ status: "ready", rows: [
      { value: "Cafe\u0301", key: "caf\u00E9", issue: null }, { value: "Renamed", key: "renamed", issue: null },
    ] });
    expect(writeNoteAliasDraft(expected, [])).toEqual({ ok: true, body: expected.replace('["Cafe\u0301", "Renamed"]', "[]") });
  });

  it("round-trips multiline flow sequences and preserves non-alias comments and escaping", () => {
    const body = `\uFEFF---\n'aliases': [\n 'Old', # item\n 'Next'\n] # field\n# related\nother: [ 1, true ]\n---\n[[Old]]`;
    expect(writeNoteAliasDraft(body, ["Old", "Next"])).toEqual({ ok: true, body });
    const next = `\uFEFF---\n'aliases': ["Next", "X, \\"Y\\""] # field\n# related\nother: [ 1, true ]\n---\n[[Old]]`;
    expect(writeNoteAliasDraft(body, ["Next", 'X, "Y"'])).toEqual({ ok: true, body: next });
    expect(parseNoteMarkdown(next).links).toMatchObject([{ target: "Old" }]);
    expect(parseNoteMarkdown(next).aliases).toEqual(["Next", 'X, "Y"']);
  });

  it("reports legacy row issues and preserves unrelated rows when repairing them individually", () => {
    const body = "---\naliases: ['  ', 'bad#name', A/Plan, Plan.md, ' Cafe\u0301 ', CAF\u00C9, ' CAF\u00C9 ']\n---\n";
    const { rows } = readNoteAliasDraft(body);
    expect(rows.map(({ issue }) => issue)).toEqual(["empty", "invalid", "path", "path", null, "duplicate", "duplicate"]);
    const originalValues = rows.map(({ value }) => value);
    expect(writeNoteAliasDraft(body, originalValues)).toEqual({ ok: true, body });
    const repaired = ["Fixed", ...originalValues.slice(1)];
    const next = writeNoteAliasDraft(body, repaired);
    expect(next.ok && readNoteAliasDraft(next.body).rows.map(({ value }) => value)).toEqual(repaired);
    for (const invalid of ["  ", "bad#name", "a/Plan", "Plan.md", " caf\u00E9 "]) {
      expect(writeNoteAliasDraft(body, [...originalValues, invalid])).toEqual({ ok: false, reason: "invalid-aliases" });
    }
    expect(writeNoteAliasDraft("", ["Name", "NAME"])).toEqual({ ok: false, reason: "invalid-aliases" });
    expect(validateNoteAlias(" Cafe\u0301 ")).toEqual({ value: "Cafe\u0301", key: "caf\u00E9", issue: null });
  });

  it.each([
    ["aliases: [", "invalid-yaml"],
    ["aliases: []\naliases: []", "invalid-yaml"],
    ["aliases: []\nnested: { same: 1, same: 2 }", "invalid-yaml"],
    ["source: &name 'Old'\naliases: [*name]", "invalid-yaml"],
    ["aliases: [!custom Old]", "invalid-yaml"],
    ["aliases: [Old, true, 2]", "unsupported-aliases"],
    ["aliases: [Old, null]", "unsupported-aliases"],
    ["aliases: [&name Old]", "unsupported-aliases"],
    ["aliases: Old", "unsupported-aliases"],
    ["aliases: {Old: yes}", "unsupported-aliases"],
    ["[aliases, Old]", "unsupported-aliases"],
    ["null", "unsupported-aliases"],
  ])("rejects unsafe YAML or field shapes without returning modified Markdown (%j)", (source, reason) => {
    const body = `---\n${source}\n---\nOriginal`;
    expect(readNoteAliasDraft(body)).toEqual({ status: "unsafe", rows: [], reason });
    expect(writeNoteAliasDraft(body, ["New"])).toEqual({ ok: false, reason });
  });

  it.each(["---", "\uFEFF--- \r\naliases: [Old]\r\n", "---\n# Heading\n[[Old]]"])(
    "blocks editing unclosed frontmatter without changing Markdown parsing (%j)", (body) => {
      expect(writeNoteAliasDraft(body, ["New"])).toEqual({ ok: false, reason: "invalid-yaml" });
      expect(readNoteAliasKeys(body)).toEqual({ metadataError: true, keys: new Set() });
      expect(parseNoteMarkdown(body)).toMatchObject({ metadataError: false, contentStart: 0 });
    });

  it("reports the same effective keys as the Markdown resolver independently of draft safety", () => {
    const before = "---\naliases: [ One, ONE, ' Cafe\u0301 ', A/File, Old.md, 1 ]\n---\n[[One]]";
    const after = "---\naliases: [ CAF\u00C9, one ]\n---\n";
    expect(readNoteAliasKeys(before)).toEqual({ metadataError: false, keys: new Set(["one", "caf\u00E9"]) });
    expect(readNoteAliasKeys(before)).toEqual(readNoteAliasKeys(after));
    expect(parseNoteMarkdown(before).aliases).toEqual(["One", "Cafe\u0301"]);
    expect(readNoteAliasKeys("---\naliases: [\n---\n")).toEqual({ metadataError: true, keys: new Set() });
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

  it("resolves alias links with headings and display labels but ignores escapes and code", () => {
    const { resolve } = buildNoteIndex([a]);
    const { links } = parseNoteMarkdown("[[OLD#Section|Display]] \\[[Old]] `[[Old]]`");
    expect(links).toMatchObject([{ target: "OLD", label: "Display" }]);
    expect(resolve(links[0]!.target)).toEqual({ status: "resolved", note: a });
  });
});
