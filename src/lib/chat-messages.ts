import type { AiCallUsage, Message, MessageVariant, ToolEvent } from "./types";

export function isVariantCarrier(message: Message, anchor: string) {
  return message.role === "assistant" && !message.is_control && !message.id.startsWith("pending-")
    && message.reply_to_message_id === anchor;
}

function summarizeVariant(message: Message): MessageVariant {
  return { id: message.id, created_at: message.created_at, summary: message.content.slice(0, 180),
    length: message.content.length, has_reasoning: Boolean(message.has_reasoning || message.reasoning),
    has_timeline: Boolean(message.timeline?.length) };
}

export function normalizeVariants(carrier: Message): MessageVariant[] {
  if (carrier.variants?.length) return carrier.variants;
  return [summarizeVariant(carrier)];
}

export function attachMessageUsage(messages: Message[], calls: AiCallUsage[]) {
  const callsByMessage = new Map<string, AiCallUsage[]>();
  for (const call of calls) if (call.message_id) {
    callsByMessage.set(call.message_id, [...(callsByMessage.get(call.message_id) ?? []), call]);
  }
  const attach = (message: Message): Message => {
    let context_summary = message.context_summary;
    if (!context_summary && typeof message.context_json === "string") {
      try { context_summary = JSON.parse(message.context_json) as Message["context_summary"]; } catch { /* malformed metadata */ }
    }
    let tools = message.tools;
    if (!tools?.length && typeof message.tool_events_json === "string") {
      try { tools = JSON.parse(message.tool_events_json) as ToolEvent[]; } catch { /* malformed metadata */ }
    }
    return { ...message, context_summary, tools, usage: callsByMessage.get(message.id) ?? [] };
  };
  return messages.map(attach);
}

export function mergeChatTransientMessage(messages: Message[], transient: Message) {
  const existingIndex = messages.findIndex((message) => message.id === transient.id);
  if (existingIndex >= 0) return messages.map((message, index) => index === existingIndex ? transient : message);
  const anchorIndex = messages.findIndex((message) => message.id === transient.reply_to_message_id);
  const next = messages.slice();
  next.splice(anchorIndex >= 0 ? anchorIndex + 1 : next.length, 0, transient);
  return next;
}

export function mergeConversationUsage(current: AiCallUsage[], incoming: AiCallUsage[]) {
  return [...new Map([...current, ...incoming].map((item) => [item.id, item])).values()];
}

export function showPendingVariant(current: Message[], anchor: string, pending: Message) {
  const carrierIndex = current.findIndex((message) => isVariantCarrier(message, anchor));
  const cleaned = carrierIndex >= 0 ? current.filter((_, index) => index !== carrierIndex) : current.slice();
  const idx = cleaned.findIndex((message) => message.id === anchor);
  if (idx >= 0) cleaned.splice(idx + 1, 0, pending); else cleaned.push(pending);
  return cleaned;
}

export function showCompletedVariant(current: Message[], anchor: string, optimisticAssistantId: string,
  entry: Message, priorVariants: MessageVariant[]) {
  const cleaned = current.filter((message) => message.id !== optimisticAssistantId && !isVariantCarrier(message, anchor));
  const idx = cleaned.findIndex((message) => message.id === anchor);
  const variants = [...priorVariants, summarizeVariant(entry)];
  cleaned.splice(idx >= 0 ? idx + 1 : cleaned.length, 0, {
    ...entry, variant_ids: variants.map((item) => item.id), variant_index: priorVariants.length, variants
  });
  return cleaned;
}
