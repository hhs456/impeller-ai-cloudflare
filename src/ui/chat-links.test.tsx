import { it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownBody } from "./markdown";
import { wikiMarkdown } from "../lib/utils";
import type { Source } from "../lib/types";

const sources: Source[] = [
  { type: "note", title: "同名", citation: "N1", noteId: "a" },
  { type: "web", title: "網站", citation: "W1", url: "https://example.org" },
  { type: "note", title: "同名", citation: "N2", noteId: "b" },
  { type: "web", title: "網站二", citation: "W2", url: "https://example.com" }
];
const render = (text: string, items = sources) => renderToStaticMarkup(
  <MarkdownBody source={wikiMarkdown(text)} chatSources={items} onWikiLink={() => {}} />);
it("links only reliable references after reload and skips partial markers and existing links", () => {
  const html = render("[N1] [W1] [N2] [W2] 同名 網站二 [W3] [N2", JSON.parse(JSON.stringify(sources)));
  expect(html.match(/<a /g)).toHaveLength(5);
  expect(render("[N1]", sources.map(({ citation: _, ...s }) => s))).not.toContain("<a ");
  expect(render("[網站](https://example.org) `[W1]` [[筆記]] https://example.com").match(/<a /g)).toHaveLength(3);
  expect(render("![圖](https://example.org/pixel)")).not.toContain("<img");
  expect(render("[x](javascript:alert) [y](file:///abc) [z](mailto:x@y.org)")).not.toContain("<a ");
});
it("renders GFM in user messages without linking citations", () => {
  const html = render("**粗體** ~~刪除~~ [N1]\n\n- [x] ok\n\n|a|b|\n|-|-|\n|1|2|", []);
  for (const token of ["<strong>", "<del>", "checkbox", "<table>", "[N1]"]) expect(html).toContain(token);
});
