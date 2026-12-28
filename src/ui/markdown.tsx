import { Check, Copy } from "lucide-react";
import { memo, useMemo, useState } from "react";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { chatLinks, followWeb, webUrl } from "./chat-links";
import type { Source } from "../lib/types";
import { safeMarkdownUrl } from "./markdown-url";
import { markdownSourceMarkerPlugin } from "../lib/markdown-source";
import type { MarkdownSourceOffsets } from "../lib/markdown-source";

const markdownPlugins = [remarkGfm];

function rawText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(rawText).join("");
  if (node && typeof node === "object" && "props" in node) return rawText((node as { props: { children?: ReactNode } }).props.children);
  return "";
}

type SourceAttributes = {
  "data-source-start"?: string;
  "data-source-offsets"?: string;
  "data-source-block-start"?: string;
  "data-source-block-end"?: string;
};

function CodeBlock({ code, language, sourceAttributes }: { code: string; language?: string; sourceAttributes?: SourceAttributes }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="code-block">
      <div className="code-bar">
        <span>{language ?? "code"}</span>
        <button type="button" onClick={() => void copy()} aria-label="複製程式碼">
          {copied ? <Check size={13} strokeWidth={2.4} aria-hidden="true" /> : <Copy size={13} strokeWidth={1.9} aria-hidden="true" />}
          <span>{copied ? "已複製" : "複製"}</span>
        </button>
      </div>
      <pre><code className={sourceAttributes ? "md-source-leaf" : undefined} {...sourceAttributes}>{code}</code></pre>
    </div>
  );
}

export const MarkdownBody = memo(function MarkdownBody({
  source, chatSources, onCitation,
  onWikiLink,
  sourceOffsets,
  className = ""
}: {
  source: string;
  chatSources?: Source[];
  onCitation?: (source: Source) => void;
  onWikiLink?: (target: string) => void;
  sourceOffsets?: MarkdownSourceOffsets;
  className?: string;
}) {
  const plugins = useMemo(() => chatSources ? [remarkGfm, chatLinks(chatSources)] : sourceOffsets ? [remarkGfm, markdownSourceMarkerPlugin(sourceOffsets)] : markdownPlugins, [sourceOffsets, chatSources]);
  const components = useMemo(() => ({
    a: (props: AnchorHTMLAttributes<HTMLAnchorElement> & { href?: string }) => {
      const { href, children, ...rest } = props;
      if (href?.startsWith("wiki:")) {
        return (
          <a
            {...rest}
            href="#"
            className="wiki-link"
            data-wiki-target={sourceOffsets ? href.slice(5) : undefined}
            onClick={(event) => { event.preventDefault(); onWikiLink?.(href.slice(5)); }}
          >
            {children}
          </a>
        );
      }
      if (chatSources) {
        const citation = href?.match(/^cite:(\d+)$/);
        if (citation) {
          const item = chatSources[Number(citation[1])];
          if (!item) return <>{children}</>;
          if (item.type === "note") return <a href="#" onClick={e => { e.preventDefault(); onCitation?.(item); }}>{children}</a>;
          const url = webUrl(item.url);
          return url ? <a href={url} target="_blank" rel="noreferrer" onClick={e => followWeb(e, url)}>{children}</a> : <>{children}</>;
        }
        const url = webUrl(href);
        return url ? <a href={url} target="_blank" rel="noreferrer" onClick={e => followWeb(e, url)}>{children}</a> : <>{children}</>;
      }
      return <a {...rest} href={href} target="_blank" rel="noreferrer">{children}</a>;
    },
    ...(chatSources ? { img: ({ alt }: { alt?: string }) => <>{alt}</> } : {}),
    pre: ({ children }: { children?: ReactNode }) => {
      const child = Array.isArray(children) ? children[0] : children;
      if (child && typeof child === "object" && "props" in child) {
        const inner = child as { props: { className?: string; children?: ReactNode } & SourceAttributes };
        const language = /language-(\w+)/.exec(inner.props.className ?? "")?.[1];
        const sourceAttributes = inner.props["data-source-start"] || inner.props["data-source-offsets"]
          || inner.props["data-source-block-start"] ? {
            "data-source-start": inner.props["data-source-start"],
            "data-source-offsets": inner.props["data-source-offsets"],
            "data-source-block-start": inner.props["data-source-block-start"],
            "data-source-block-end": inner.props["data-source-block-end"]
          } : undefined;
        return <CodeBlock language={language} code={rawText(inner.props.children).replace(/\n$/, "")} sourceAttributes={sourceAttributes} />;
      }
      return <pre>{children}</pre>;
    }
  }), [onWikiLink, sourceOffsets, chatSources, onCitation]);

  return (
    <div className={`prose ${className}`}>
      <ReactMarkdown
        remarkPlugins={plugins}
        urlTransform={chatSources ? url => /^(wiki:|cite:)/.test(url) ? url : webUrl(url) ?? "" : onWikiLink ? safeMarkdownUrl : defaultUrlTransform}
        components={components}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
});
