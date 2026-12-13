import { Check, Copy } from "lucide-react";
import { memo, useMemo, useState } from "react";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { safeMarkdownUrl } from "./markdown-url";

const markdownPlugins = [remarkGfm];

function rawText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(rawText).join("");
  if (node && typeof node === "object" && "props" in node) return rawText((node as { props: { children?: ReactNode } }).props.children);
  return "";
}

function CodeBlock({ code, language }: { code: string; language?: string }) {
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
      <pre><code>{code}</code></pre>
    </div>
  );
}

export const MarkdownBody = memo(function MarkdownBody({
  source,
  onWikiLink,
  className = ""
}: {
  source: string;
  onWikiLink?: (target: string) => void;
  className?: string;
}) {
  const components = useMemo(() => ({
    a: (props: AnchorHTMLAttributes<HTMLAnchorElement> & { href?: string }) => {
      const { href, children, ...rest } = props;
      if (href?.startsWith("wiki:")) {
        return (
          <a
            {...rest}
            href="#"
            className="wiki-link"
            onClick={(event) => { event.preventDefault(); onWikiLink?.(href.slice(5)); }}
          >
            {children}
          </a>
        );
      }
      return <a {...rest} href={href} target="_blank" rel="noreferrer">{children}</a>;
    },
    pre: ({ children }: { children?: ReactNode }) => {
      const child = Array.isArray(children) ? children[0] : children;
      if (child && typeof child === "object" && "props" in child) {
        const inner = child as { props: { className?: string; children?: ReactNode } };
        const language = /language-(\w+)/.exec(inner.props.className ?? "")?.[1];
        return <CodeBlock language={language} code={rawText(inner.props.children).replace(/\n$/, "")} />;
      }
      return <pre>{children}</pre>;
    }
  }), [onWikiLink]);

  return (
    <div className={`prose ${className}`}>
      <ReactMarkdown
        remarkPlugins={markdownPlugins}
        urlTransform={onWikiLink ? safeMarkdownUrl : defaultUrlTransform}
        components={components}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
});
