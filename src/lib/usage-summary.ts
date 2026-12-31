import type { AiCallUsage } from "./types";

type Usage = Pick<AiCallUsage, "provider" | "cost_usd" | "cost_source" | "usage_status">;

export function usageSummary(calls: Usage[]) {
  const names: Record<string, string> = { builtin:"本機 E5", ollama: "Ollama", compatible: "OpenAI 相容服務", chatgpt: "ChatGPT 方案", openai: "OpenAI API", openrouter: "OpenRouter" };
  const providers = [...new Set(calls.map(call => call.provider))];
  return providers.map(provider => {
    const rows = calls.filter(call => call.provider === provider);
    const known = rows.filter(call => typeof call.cost_usd === "number");
    const amount = known.reduce((sum, item) => sum + (item.cost_usd ?? 0), 0);
    const detail = [names[provider] ?? provider, rows.length + " 次"];
    if (known.length) {
      detail.push((known.length < rows.length ? "已知小計 " : "") + "US$" + amount.toFixed(6));
      if (known.some(item => item.cost_source === "estimated")) detail.push("含估算費用");
    }
    if (known.length < rows.length) detail.push(provider === "chatgpt" ? "額度依方案用量頁" : "費用未提供");
    if (rows.some(item => item.usage_status === "estimated")) detail.push("含估算用量");
    if (rows.some(item => item.usage_status === "unavailable")) detail.push("用量未提供");
    return detail.join(" · ");
  }).join(" ／ ");
}
