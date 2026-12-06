import { describe, expect, it, vi } from "vitest";
import { loadProposalWebSources } from "./index";

describe("proposal web search", () => {
  it("runs Tavily search when explicitly enabled even if the conversation default is off", async () => {
    const getApiKey = vi.fn(async () => "tavily-key");
    const search = vi.fn(async () => ({ sources: [{ type: "web", url: "https://example.com" }] }));
    const result = await loadProposalWebSources(true, "note: current facts", getApiKey, search);
    expect(result).toMatchObject({ performed: true, missingCredential: false, sources: [{ url: "https://example.com" }] });
    expect(getApiKey).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledWith("tavily-key", "note: current facts");
  });

  it("does not call Tavily when the proposal toggle is disabled", async () => {
    const getApiKey = vi.fn(async () => "tavily-key");
    const search = vi.fn(async () => ({ sources: [] }));
    await expect(loadProposalWebSources(false, "instruction", getApiKey, search))
      .resolves.toEqual({ sources: [], performed: false, missingCredential: false });
    expect(getApiKey).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });
});
