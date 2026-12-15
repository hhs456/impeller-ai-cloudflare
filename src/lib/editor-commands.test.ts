import { describe, expect, it } from "vitest";
import { applyEditorCommand, canIndentMarkdown } from "./editor-commands";

describe("Markdown editor commands", () => {
  it("wraps selected text, inserts selectable placeholders, and preserves selection direction", () => {
    const source = "one two";
    const wrapped = applyEditorCommand(source, { start: 4, end: 7, direction: "backward" }, "bold");
    expect(wrapped).toEqual({ value: "one **two**", selection: { start: 6, end: 9, direction: "backward" } });

    const placeholder = applyEditorCommand(source, { start: 4, end: 4 }, "italic");
    expect(placeholder.value).toBe("one *斜體文字*two");
    expect(placeholder.value.slice(placeholder.selection.start, placeholder.selection.end)).toBe("斜體文字");
  });

  it("formats selected lines without changing other text or CRLF endings", () => {
    const source = "before\r\nfirst\r\nsecond\r\nafter";
    const start = source.indexOf("first");
    const end = source.indexOf("second") + "second".length;
    const result = applyEditorCommand(source, { start, end }, "quote");
    expect(result.value).toBe("before\r\n> first\r\n> second\r\nafter");
    expect(result.value.slice(result.selection.start, result.selection.end)).toBe("first\r\n> second");
  });

  it("toggles headings and builds list and task prefixes", () => {
    expect(applyEditorCommand("## Title\n", { start: 0, end: 8 }, "heading").value).toBe("Title\n");
    expect(applyEditorCommand("Title\nNext", { start: 0, end: 10 }, "heading").value).toBe("## Title\n## Next");
    expect(applyEditorCommand("first\nsecond", { start: 0, end: 12 }, "numberedList").value).toBe("1. first\n2. second");
    expect(applyEditorCommand("first", { start: 0, end: 5 }, "taskList").value).toBe("- [ ] first");
  });

  it("chooses safe inline and fenced-code delimiters", () => {
    const inline = applyEditorCommand("a`b", { start: 0, end: 3 }, "inlineCode");
    expect(inline.value).toBe("``a`b``");

    const source = "x```y\nafter";
    const block = applyEditorCommand(source, { start: 0, end: 5 }, "codeBlock");
    expect(block.value).toBe("````\nx```y\n````\nafter");
    expect(block.value.slice(block.selection.start, block.selection.end)).toBe("x```y");
  });

  it("inserts links and protects valid or unclosed frontmatter", () => {
    const link = applyEditorCommand("label", { start: 0, end: 5 }, "link");
    expect(link.value).toBe("[label](https://)");
    expect(link.value.slice(link.selection.start, link.selection.end)).toBe("https://");

    const metadata = "---\naliases: [Old]\n---\n\nBody";
    expect(applyEditorCommand(metadata, { start: 0, end: 7 }, "bold").value).toBe(metadata);
    expect(applyEditorCommand("---\naliases: [", { start: 5, end: 12 }, "heading").value).toBe("---\naliases: [");
  });

  it("only intercepts indentation for list and fenced-code contexts", () => {
    const list = "- one\n- two";
    expect(canIndentMarkdown(list, 0, list.length)).toBe(true);
    expect(applyEditorCommand(list, { start: 0, end: list.length }, "indent").value).toBe("  - one\n  - two");
    expect(applyEditorCommand("paragraph", { start: 0, end: 9 }, "indent").value).toBe("paragraph");

    const code = "```\nline\n```";
    expect(canIndentMarkdown(code, 4, 8)).toBe(true);
    expect(applyEditorCommand(code, { start: 4, end: 8 }, "indent").value).toBe("```\n  line\n```");
  });
});
