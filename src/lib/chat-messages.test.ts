import { expect, it } from "vitest";
import { attachMessageUsage, mergeChatTransientMessage, mergeConversationUsage, normalizeVariants,
  showCompletedVariant, showPendingVariant } from "./chat-messages";
import type { AiCallUsage, Message } from "./types";

const question: Message = { id: "q", role: "user", content: "?", selected_reply_id: "a" };
const answer: Message = { id: "a", role: "assistant", content: "x".repeat(181), reply_to_message_id: "q",
  reasoning: "reason", timeline: [{ type: "reasoning", start: 0, end: 6 }] };
const pending: Message = { ...answer, id: "pending-b", content: "" };
const call: AiCallUsage = { id: "1", message_id: "a", call_type: "chat", provider: "test", model: "test",
  input_tokens: 5, output_tokens: 1, cached_tokens: null, cost_usd: 0.02, input_price_per_million: null,
  output_price_per_million: null, usage_status: "actual", cost_source: "actual", created_at: "2026-01-01" };

it("shows a regenerated answer beside its parent while preserving branch history and control messages", () => {
  const control = { ...answer, id: "control", is_control: true };
  const original = [question, control, answer];
  const prior = normalizeVariants(answer);
  expect(prior).toMatchObject([{ id: "a", summary: "x".repeat(180), length: 181, has_reasoning: true, has_timeline: true }]);
  const loading = showPendingVariant(original, "q", pending);
  expect(loading).toEqual([question, pending, control]);
  const result = showCompletedVariant(loading, "q", pending.id, { ...answer, id: "b" }, prior);
  expect(result).toMatchObject([{ selected_reply_id: "a" }, { id: "b", variant_ids: ["a", "b"], variant_index: 1 }, control]);
  expect(normalizeVariants(result[1]).map(item => item.id)).toEqual(["a", "b"]);
  expect(original).toEqual([question, control, answer]);
});

it("inserts transient replies after the parent, replaces matching IDs and appends without a parent", () => {
  const loaded = mergeChatTransientMessage([question, answer], pending);
  expect(loaded).toEqual([question, pending, answer]);
  const updated = { ...pending, content: "delta" };
  expect(mergeChatTransientMessage(loaded, updated)).toEqual([question, updated, answer]);
  expect(mergeChatTransientMessage([answer], pending)).toEqual([answer, pending]);
});

it("keeps the latest snapshot per call and attaches only matching calls in order", () => {
  const other = { ...call, id: "2" };
  const orphan = { ...call, id: "3", message_id: null };
  const calls = mergeConversationUsage([{ ...call, cost_usd: null }, other], [call, orphan]);
  expect(calls).toEqual([call, other, orphan]);
  const tools = [{ name: "lookup", label: "test", status: "done" }];
  const context = { graphLayers: 1, graphNodes: 2, excerptCount: 0, omitted: 0 };
  const messages = attachMessageUsage([{ ...question, context_json: "{", tool_events_json: "{" },
    { ...answer, context_json: JSON.stringify(context), tool_events_json: JSON.stringify(tools) }], calls);
  expect(messages[0]).toMatchObject({ usage: [], tools: undefined, context_summary: undefined });
  expect(messages[1]).toMatchObject({ usage: [call, other], tools, context_summary: context });
});
