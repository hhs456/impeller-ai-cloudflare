import { describe, expect, it } from "vitest";
import { estimateUsage, fitContext, parseProviderUsage, rankGraphNodes } from "./ai";

describe("OpenRouter usage normalization", () => {
  it("reads provider token, cache and cost fields", () => {
    expect(parseProviderUsage({
      prompt_tokens: 120, completion_tokens: 30, cost: 0.0004,
      prompt_tokens_details: { cached_tokens: 50 }
    })).toEqual({ inputTokens: 120, outputTokens: 30, cachedTokens: 50, providerCost: 0.0004 });
  });

  it("estimates missing usage and snapshots model prices", () => {
    const usage = estimateUsage(null, "輸入", "回覆", "0.000001", "0.000002");
    expect(usage.usageStatus).toBe("estimated");
    expect(usage.costSource).toBe("estimated");
    expect(usage.inputPricePerMillion).toBe(1);
    expect(usage.costUsd).not.toBeNull();
  });

  it("refuses requests which exceed the model context after output reserve", () => {
    expect(fitContext([{ role: "user", content: "x".repeat(500) }], 100, 32)).toBeNull();
    expect(fitContext([{ role: "user", content: "short" }], 1000, 100)).not.toBeNull();
  });

  it("keeps graph nodes within the cap and prioritizes direct Wiki links", () => {
    const nodes = Array.from({ length: 60 }, (_, index) => ({
      id: String(index), depth: index < 2 ? 2 : 1,
      relation: new Set(index === 59 ? ["共享標籤"] : index === 58 ? ["正向連結"] : []),
      sharedTags: new Set(index === 59 ? ["one", "two", "three"] : [])
    }));
    const ranked = rankGraphNodes(nodes, 40);
    expect(ranked).toHaveLength(40);
    expect(ranked[0]?.relation.has("正向連結")).toBe(true);
    expect(ranked.some((node) => node.depth === 2)).toBe(false);
  });

  it("ranks new graph edges by target ID rather than display labels", () => {
    const oneTarget = { id: "one", depth: 1, relation: new Set(["共享標籤"]), sharedTags: new Set(["Same"]),
      sharedTargetIds: new Set(["note:1"]) };
    const twoTargetsSameLabel = { id: "two", depth: 1, relation: new Set(["共享標籤"]), sharedTags: new Set(["Same"]),
      sharedTargetIds: new Set(["note:1", "tag:1"]) };
    expect(rankGraphNodes([oneTarget, twoTargetsSameLabel], 2).map(({ id }) => id)).toEqual(["two", "one"]);
  });
});
