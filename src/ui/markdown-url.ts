import { defaultUrlTransform } from "react-markdown";
import { normalizeWikiTarget } from "../lib/utils";

export function safeMarkdownUrl(value: string) {
  if (!value.startsWith("wiki:")) return defaultUrlTransform(value);
  return normalizeWikiTarget(value.slice(5)) ? value : "";
}
