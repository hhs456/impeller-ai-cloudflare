export type TokenUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  providerCost: number | null;
};

export type UsageEstimate = TokenUsage & {
  usageStatus: "actual" | "estimated" | "unavailable";
  costSource: "actual" | "estimated" | "unavailable";
  costUsd: number | null;
  inputPricePerMillion: number | null;
  outputPricePerMillion: number | null;
};

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function firstNumber(...values: unknown[]): number | null {
  for (const value of values) {
    const parsed = finiteNonNegative(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

export function parseProviderUsage(value: unknown): TokenUsage | null {
  if (!value || typeof value !== "object") return null;
  const usage = value as Record<string, unknown>;
  const promptDetails = (usage.prompt_tokens_details ?? usage.input_tokens_details) as Record<string, unknown> | undefined;
  const inputTokens = firstNumber(usage.prompt_tokens, usage.input_tokens);
  const outputTokens = firstNumber(usage.completion_tokens, usage.output_tokens);
  const cachedTokens = firstNumber(promptDetails?.cached_tokens, usage.cached_tokens);
  const providerCost = firstNumber(usage.cost, usage.total_cost);
  if (inputTokens === null && outputTokens === null && cachedTokens === null && providerCost === null) return null;
  return { inputTokens, outputTokens, cachedTokens, providerCost };
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(new TextEncoder().encode(text).byteLength / 3);
}

export function estimateUsage(
  providerUsage: TokenUsage | null,
  inputText: string,
  outputText: string,
  inputPrice: string | null,
  outputPrice: string | null
): UsageEstimate {
  const inputRate = inputPrice === null ? null : finiteNonNegative(Number(inputPrice));
  const outputRate = outputPrice === null ? null : finiteNonNegative(Number(outputPrice));
  const inputTokens = providerUsage?.inputTokens ?? estimateTokens(inputText);
  const outputTokens = providerUsage?.outputTokens ?? estimateTokens(outputText);
  const cachedTokens = providerUsage?.cachedTokens ?? null;
  const providerCost = providerUsage?.providerCost ?? null;
  const costUsd = providerCost ?? (inputRate !== null && outputRate !== null
    ? inputTokens * inputRate + outputTokens * outputRate : null);
  const actualTokens = providerUsage?.inputTokens !== null && providerUsage?.inputTokens !== undefined
    && providerUsage.outputTokens !== null && providerUsage.outputTokens !== undefined;
  return {
    inputTokens,
    outputTokens,
    cachedTokens,
    providerCost,
    usageStatus: actualTokens ? "actual" : providerUsage ? "estimated" : inputText || outputText ? "estimated" : "unavailable",
    costSource: providerCost !== null ? "actual" : costUsd !== null ? "estimated" : "unavailable",
    costUsd,
    inputPricePerMillion: inputRate === null ? null : inputRate * 1_000_000,
    outputPricePerMillion: outputRate === null ? null : outputRate * 1_000_000
  };
}

export function fitContext<T extends { role: string; content: string }>(
  messages: T[],
  contextLength: number,
  maxOutputTokens: number
): { messages: T[]; inputTokenEstimate: number } | null {
  const inputTokenEstimate = (items: T[]) => Math.ceil(items.reduce((sum, item) => sum + estimateTokens(item.content) + 8, 0) * 1.5);
  const estimate = inputTokenEstimate(messages);
  if (estimate + maxOutputTokens > contextLength) return null;
  return { messages, inputTokenEstimate: estimate };
}

export function rankGraphNodes<T extends { depth: number; relation: Set<string>; sharedTags: Set<string> }>(nodes: T[], limit: number): T[] {
  return [...nodes].sort((a, b) => a.depth - b.depth
    || Number(b.relation.has("正向連結") || b.relation.has("反向連結")) - Number(a.relation.has("正向連結") || a.relation.has("反向連結"))
    || b.sharedTags.size - a.sharedTags.size).slice(0, Math.max(0, limit));
}

export function isWithinConsentLimits(layers: unknown, noteLimit: unknown, maxLayers: number, maxNoteLimit: number, hasAnchor: boolean): boolean {
  return typeof layers === "number" && Number.isInteger(layers)
    && typeof noteLimit === "number" && Number.isInteger(noteLimit)
    && layers >= (hasAnchor ? 1 : 0) && layers <= maxLayers
    && noteLimit >= 5 && noteLimit <= maxNoteLimit;
}
