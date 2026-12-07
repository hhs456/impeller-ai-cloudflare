export type Provider = "openrouter" | "tavily";

export type Preferences = {
  defaultModel: string;
  notesEnabled: boolean;
  webEnabled: boolean;
  temperature: number;
  maxTokens: number;
  maxToolCalls: number;
  systemInstructions: string;
};

export const DEFAULT_PREFERENCES: Preferences = {
  defaultModel: "openai/gpt-4o-mini",
  notesEnabled: false,
  webEnabled: false,
  temperature: 0.4,
  maxTokens: 2048,
  maxToolCalls: 7,
  systemInstructions: ""
};

export function isProvider(value: unknown): value is Provider {
  return value === "openrouter" || value === "tavily";
}

export function isModelId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && /^[\w.-]+\/[\w.:+-]+$/.test(value);
}

export function parsePreferences(value: unknown): Preferences | null {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  if (!isModelId(input.defaultModel)
    || typeof input.notesEnabled !== "boolean"
    || typeof input.webEnabled !== "boolean"
    || typeof input.temperature !== "number" || !Number.isFinite(input.temperature) || input.temperature < 0 || input.temperature > 2
    || !Number.isInteger(input.maxTokens) || Number(input.maxTokens) < 1 || Number(input.maxTokens) > 8192
    || !Number.isInteger(input.maxToolCalls) || Number(input.maxToolCalls) < 1 || Number(input.maxToolCalls) > 10
    || typeof input.systemInstructions !== "string" || input.systemInstructions.length > 4000) return null;
  return {
    defaultModel: input.defaultModel,
    notesEnabled: input.notesEnabled,
    webEnabled: input.webEnabled,
    temperature: input.temperature,
    maxTokens: Number(input.maxTokens),
    maxToolCalls: Number(input.maxToolCalls),
    systemInstructions: input.systemInstructions
  };
}

function decodeBase64(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function encodeBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function asArrayBuffer(value: Uint8Array): ArrayBuffer {
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
}

async function importMasterKey(secret: string): Promise<CryptoKey> {
  const raw = /^[0-9a-fA-F]{64}$/.test(secret)
    ? Uint8Array.from(secret.match(/.{2}/g)!, (pair) => Number.parseInt(pair, 16))
    : decodeBase64(secret);
  if (raw.byteLength !== 32) throw new Error("USER_SETTINGS_ENCRYPTION_KEY 必須是 32 位元組的 Base64 或 64 字元十六進位值。");
  return crypto.subtle.importKey("raw", asArrayBuffer(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
}

function additionalData(ownerId: string, provider: Provider) {
  return new TextEncoder().encode(`${ownerId}:${provider}:v1`);
}

export async function encryptCredential(secret: string, ownerId: string, provider: Provider, plaintext: string) {
  const key = await importMasterKey(secret);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: asArrayBuffer(nonce), additionalData: asArrayBuffer(additionalData(ownerId, provider)) }, key, new TextEncoder().encode(plaintext));
  return { ciphertext: encodeBase64(new Uint8Array(ciphertext)), nonce: encodeBase64(nonce) };
}

export async function decryptCredential(secret: string, ownerId: string, provider: Provider, ciphertext: string, nonce: string) {
  try {
    const key = await importMasterKey(secret);
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: asArrayBuffer(decodeBase64(nonce)), additionalData: asArrayBuffer(additionalData(ownerId, provider)) }, key, asArrayBuffer(decodeBase64(ciphertext)));
    return new TextDecoder().decode(plaintext);
  } catch {
    throw new Error("無法解密已儲存的憑證。請確認加密主金鑰未變更，或重新設定此供應商憑證。");
  }
}

export function maskCredential(configured: boolean) {
  return configured ? "••••••••" : "";
}
