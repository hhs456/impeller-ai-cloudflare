import { createElement } from "react";
import ReactMarkdown from "react-markdown";
import { renderToStaticMarkup } from "react-dom/server";
import remarkGfm from "remark-gfm";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { describe, expect, it } from "vitest";
import { parseNoteMarkdown } from "../../shared/note-markdown";
import { markdownSourceMarkerPlugin, mapMarkdownNodeOffsets, toSourceOffset, toTextareaOffset, wikiMarkdownWithSourceOffsets } from "./markdown-source";
import { safeMarkdownUrl } from "../ui/markdown-url";
import { MarkdownBody } from "../ui/markdown";
import { wikiMarkdown } from "./utils";

const body = [
  "\uFEFF---",
  "aliases: [Old]",
  "---",
  "",
  "# 繁體標題 😀",
  "",
  "Echo **same** and *italic* [same](https://example.org) [[target|same]] [[Target]] &amp; \\*escaped\\*",
  "",
  "- outer",
  "  - nested **same**",
  "",
  "`code span` and",
  "```ts",
  "const token = \"same\";",
  "```",
  ""
].join("\r\n");

type Node = {
  type: string;
  value?: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: Node[];
};

function markdownTree(markdown: string) {
  return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as Node;
}

function nodesOfType(root: Node, type: string) {
  const result: Node[] = [];
  const visit = (node: Node) => {
    if (node.type === type) result.push(node);
    node.children?.forEach(visit);
  };
  visit(root);
  return result;
}

describe("Markdown source offset proof", () => {
  const mapped = wikiMarkdownWithSourceOffsets(body, parseNoteMarkdown(body));
  const tree = markdownTree(mapped.markdown);

  it("keeps transformed Wiki text aligned with the original and UTF-16 offsets", () => {
    expect(mapped.markdown).toBe(wikiMarkdown(body, parseNoteMarkdown(body)));
    expect(mapped.markdown).not.toContain("aliases: [Old]");

    const same = nodesOfType(tree, "text").filter((node) => node.value === "same");
    expect(same).toHaveLength(4);
    for (const node of same) {
      const source = mapMarkdownNodeOffsets(mapped, node).offsets;
      expect(source).not.toBeNull();
      expect(body.slice(source![0], source!.at(-1))).toBe("same");
    }

    const heading = nodesOfType(tree, "text").find((node) => node.value === "繁體標題 😀")!;
    const headingOffsets = mapMarkdownNodeOffsets(mapped, heading).offsets!;
    expect(body.slice(headingOffsets[0], headingOffsets.at(-1))).toBe("繁體標題 😀");
    expect(headingOffsets.at(-1)! - headingOffsets[0]!).toBe(heading.value!.length);
  });

  it("maps entity and escaped punctuation to token boundaries", () => {
    const escaped = nodesOfType(tree, "text").find((node) => node.value?.includes("& *escaped*"))!;
    const offsets = mapMarkdownNodeOffsets(mapped, escaped).offsets!;
    const entity = escaped.value!.indexOf("&");
    const sourceEntity = body.indexOf("&amp;");
    expect(offsets[entity]).toBe(sourceEntity);
    expect(offsets[entity + 1]).toBe(sourceEntity + "&amp;".length);

    const escapedAsterisk = escaped.value!.indexOf("*escaped");
    const sourceAsterisk = body.indexOf("\\*escaped");
    expect(offsets[escapedAsterisk]).toBe(sourceAsterisk);
    expect(offsets[escapedAsterisk + 1]).toBe(sourceAsterisk + 2);

    const numericBody = "Value &#x1F600;";
    const numericSource = wikiMarkdownWithSourceOffsets(numericBody);
    const emoji = nodesOfType(markdownTree(numericSource.markdown), "text").find((node) => node.value === "Value 😀")!;
    const emojiOffsets = mapMarkdownNodeOffsets(numericSource, emoji).offsets!;
    expect(numericBody.slice(emojiOffsets[6], emojiOffsets.at(-1))).toBe("&#x1F600;");

    const uncommonSource = wikiMarkdownWithSourceOffsets("Text &NotEqualTilde; end");
    const uncommon = nodesOfType(markdownTree(uncommonSource.markdown), "text").find((node) => node.value?.includes("end"))!;
    expect(mapMarkdownNodeOffsets(uncommonSource, uncommon).offsets).toBeNull();
    expect(mapMarkdownNodeOffsets(uncommonSource, uncommon).block).not.toBeNull();
  });

  it("maps inline and fenced code content across CRLF normalization", () => {
    const inline = nodesOfType(tree, "inlineCode").find((node) => node.value === "code span")!;
    const inlineOffsets = mapMarkdownNodeOffsets(mapped, inline).offsets!;
    expect(body.slice(inlineOffsets[0], inlineOffsets.at(-1))).toBe("code span");

    const code = nodesOfType(tree, "code").find((node) => node.value?.includes("const token"))!;
    const codeOffsets = mapMarkdownNodeOffsets(mapped, code).offsets!;
    expect(body.slice(codeOffsets[0], codeOffsets.at(-1))).toBe('const token = "same";');
    expect(codeOffsets.at(-1)! - codeOffsets[0]!).toBe(code.value!.length);
  });

  it("renders source leaf markers through the ReactMarkdown GFM pipeline", () => {
    const html = renderToStaticMarkup(createElement(ReactMarkdown, {
      remarkPlugins: [remarkGfm, markdownSourceMarkerPlugin(mapped)],
      urlTransform: safeMarkdownUrl
    }, mapped.markdown));

    expect(html).toContain("<h1><span class=\"md-source-leaf\"");
    expect(html).toContain("<strong><span class=\"md-source-leaf\"");
    expect(html).toContain("<ul>");
    expect(html).toContain("<code class=\"language-ts md-source-leaf\"");
    expect(html).toContain("href=\"wiki:Target\"");
    expect(html).not.toContain("aliases: [Old]");
  });

  it("preserves code block markers through the shared note renderer", () => {
    const html = renderToStaticMarkup(createElement(MarkdownBody, {
      source: mapped.markdown,
      sourceOffsets: mapped,
      onWikiLink: () => {}
    }));
    expect(html).toContain("<span>ts</span>");
    expect(html).toContain("<code class=\"md-source-leaf\" data-source-start=\"");
    expect(html).toContain("data-wiki-target=\"target\"");
  });

  it("converts source CRLF offsets to textarea LF offsets without splitting UTF-16 text", () => {
    const source = "A\r\n😀\r\n";
    expect(toTextareaOffset(source, 3)).toBe(2);
    expect(toTextareaOffset(source, 5)).toBe(4);
    expect(toSourceOffset(source, 2)).toBe(3);
    expect(toSourceOffset(source, 4)).toBe(5);
  });
});
