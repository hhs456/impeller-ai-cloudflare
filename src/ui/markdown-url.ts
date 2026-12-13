import { defaultUrlTransform } from "react-markdown";

export function safeMarkdownUrl(value: string) {
  if (!value.startsWith("wiki:")) return defaultUrlTransform(value);
  // Validate the transport syntax here; only the click handler decodes the target.
  return /^wiki:(?:[a-z\d_.!~*'\-]|%[\da-f]{2})+$/i.test(value) ? value : "";
}
