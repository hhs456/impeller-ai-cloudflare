import type { Root, Parent, PhrasingContent } from "mdast";
import type { Source } from "../lib/types";

export function webUrl(value?: string) {
  if (!value || !/^https?:\/\//i.test(value)) return;
  try { return new URL(value).href; } catch { return; }
}

export function followWeb(event: React.MouseEvent, url?: string) {
  const href = webUrl(url);
  if (!href || import.meta.env.MODE === "native") event.preventDefault();
  if (href && import.meta.env.MODE === "native") {
    void import("@tauri-apps/api/core").then(({ invoke }) => invoke("open_web_url", { url: href }))
      .catch(() => window.alert("無法開啟瀏覽器，請確認裝置設定。"));
  }
}

export function chatLinks(sources: Source[]) {
  const targets = new Map<string, number>();
  const mixed = new Set(sources.map(s => s.type)).size > 1;
  const counts = { note: 0, web: 0 };
  sources.forEach((s, index) => {
    const label = (s.type === "note" ? "N" : "W") + ++counts[s.type];
    if (s.type === "web" && !webUrl(s.url)) return;
    if (s.citation === label || (!s.citation && !mixed)) targets.set("[" + label + "]", index);
    if (typeof s.title === "string" && s.title.trim() && s.title.length <= 300 && !/[\[\]\n]/.test(s.title)
      && sources.filter(other => other.title === s.title).length === 1) targets.set(s.title, index);
  });
  const names = [...targets.keys()].sort((a,b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^{}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp("\\[[NW]\\d+\\]" + (names.length ? "|" + names.join("|") : ""), "gu");
  function walk(parent: Parent) {
    parent.children = parent.children.flatMap((node): Parent["children"] => {
      if (node.type === "link" || node.type === "linkReference") return [node];
      if ("children" in node) walk(node);
      if (node.type !== "text") return [node];
      const parts: PhrasingContent[] = [];
      let cursor = 0;
      for (const m of node.value.matchAll(pattern)) {
        const index = targets.get(m[0]);
        if (index === undefined) continue;
        const end = m.index + m[0].length;
        if (/^\w/.test(m[0]) && /\w/.test(node.value[m.index - 1] ?? "") ||
            /\w$/.test(m[0]) && /\w/.test(node.value[end] ?? "")) continue;
        parts.push({ type: "text", value: node.value.slice(cursor, m.index) },
          { type: "link", url: "cite:" + index, children: [{ type: "text", value: m[0] }] });
        cursor = end;
      }
      parts.push({ type: "text", value: node.value.slice(cursor) });
      return parts;
    });
  }
  return () => (tree: Root) => walk(tree);
}
