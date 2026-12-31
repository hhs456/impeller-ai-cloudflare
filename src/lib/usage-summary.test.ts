import { expect, it } from "vitest";
import { usageSummary } from "./usage-summary";

it("分列供應商，未知費用不算成免費，部分估價標示小計", () => {
  const unknown = {provider:"openai",cost_usd:null,cost_source:"unavailable",usage_status:"actual"} as const;
  const summary = usageSummary([unknown,{...unknown,provider:"chatgpt"},
    {...unknown,cost_usd:0.01,cost_source:"estimated"}]);
  expect(summary).toContain("OpenAI API · 2 次 · 已知小計 US$0.010000 · 含估算費用 · 費用未提供");
  expect(summary).toContain("ChatGPT 方案 · 1 次 · 額度依方案用量頁");
  expect(usageSummary([unknown])).not.toContain("US$");
});
