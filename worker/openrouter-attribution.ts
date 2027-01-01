export function openRouterAttributionHeaders(referer?: string): Record<string, string> {
  const normalizedReferer = referer?.trim();
  return {
    ...(normalizedReferer ? { "HTTP-Referer": normalizedReferer } : {}),
    "X-OpenRouter-Title": "Impeller Pages"
  };
}
