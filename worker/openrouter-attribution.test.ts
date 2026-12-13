import { describe, expect, it } from "vitest";
import { openRouterAttributionHeaders } from "./openrouter-attribution";

describe("openRouterAttributionHeaders", () => {
  it("identifies Impeller AI and its app URL", () => {
    expect(openRouterAttributionHeaders(" https://impeller-ai.example.com ")).toEqual({
      "HTTP-Referer": "https://impeller-ai.example.com",
      "X-OpenRouter-Title": "Impeller AI"
    });
  });

  it("keeps the app title when no referer is configured", () => {
    expect(openRouterAttributionHeaders()).toEqual({ "X-OpenRouter-Title": "Impeller AI" });
  });
});
