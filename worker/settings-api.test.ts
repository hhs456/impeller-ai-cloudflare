import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "./index";
import type { Env } from "./types";

type StoredCredential = {
  active_ciphertext: string | null; active_nonce: string | null; pending_ciphertext: string | null;
  pending_nonce: string | null; validated_at: string | null;
};

class MemoryD1 {
  credentials = new Map<string, StoredCredential>();
  preferences = new Map<string, Record<string, unknown>>();

  prepare(query: string) {
    const db = this;
    let args: unknown[] = [];
    const statement = {
      bind(...values: unknown[]) { args = values; return statement; },
      async first<T>() {
        if (query.includes("FROM ai_credentials")) return (db.credentials.get(`${args[0]}:${args[1]}`) ?? null) as T | null;
        if (query.includes("FROM ai_preferences")) return (db.preferences.get(String(args[0])) ?? null) as T | null;
        return null;
      },
      async all<T>() { return { results: [] as T[] }; },
      async run() {
        if (query.startsWith("INSERT INTO ai_credentials")) {
          const owner = String(args[0]); const provider = String(args[1]);
          const current: StoredCredential = db.credentials.get(`${owner}:${provider}`) ?? {
            active_ciphertext: null, active_nonce: null, pending_ciphertext: null, pending_nonce: null, validated_at: null
          };
          db.credentials.set(`${owner}:${provider}`, { ...current, pending_ciphertext: String(args[2]), pending_nonce: String(args[3]) });
        } else if (query.includes("active_ciphertext = pending_ciphertext")) {
          const key = `${args[0]}:${args[1]}`; const current = db.credentials.get(key);
          if (current && current.pending_nonce === args[2]) {
            db.credentials.set(key, { ...current, active_ciphertext: current.pending_ciphertext, active_nonce: current.pending_nonce,
              pending_ciphertext: null, pending_nonce: null, validated_at: "now" });
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        } else if (query.includes("pending_ciphertext = NULL") && query.includes("pending_nonce = ?")) {
          const key = `${args[0]}:${args[1]}`; const current = db.credentials.get(key);
          if (current && current.pending_nonce === args[2]) db.credentials.set(key, { ...current, pending_ciphertext: null, pending_nonce: null });
        } else if (query.includes("active_ciphertext = NULL")) {
          const key = `${args[0]}:${args[1]}`; const current = db.credentials.get(key);
          if (current) db.credentials.set(key, { ...current, active_ciphertext: null, active_nonce: null, pending_ciphertext: null, pending_nonce: null, validated_at: null });
        } else if (query.startsWith("INSERT INTO ai_preferences")) {
          db.preferences.set(String(args[0]), { default_model: args[1], notes_enabled: args[2], web_enabled: args[3], temperature: args[4], max_tokens: args[5], max_tool_calls: args[6], system_instructions: args[7] });
        }
        return { meta: { changes: 1 } };
      }
    };
    return statement;
  }

  async batch(statements: Array<{ run(): Promise<unknown> }>) {
    for (const statement of statements) await statement.run();
    return [];
  }
}

const db = new MemoryD1();
const masterKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/=+$/g, "");
const makeEnv = (email = "owner@example.com") => ({
  DB: db as unknown as D1Database,
  APP_ENV: "development",
  ACCESS_ALLOWED_EMAIL: email,
  DEV_AUTH_EMAIL: email,
  USER_SETTINGS_ENCRYPTION_KEY: masterKey,
  // These obsolete values must never be used as a fallback.
  OPENROUTER_API_KEY: "legacy-provider-key"
}) as unknown as Env;

async function call(path: string, env = makeEnv(), init?: RequestInit) {
  const response = await worker.fetch(new Request(`http://localhost${path}`, init), env, { waitUntil() {} });
  return { response, body: await response.json().catch(() => ({})) as Record<string, unknown> };
}

afterEach(() => vi.unstubAllGlobals());

describe("authenticated AI settings API", () => {
  it("defaults the tool-call budget to seven and validates its 1-10 range", async () => {
    const env = makeEnv();
    const baseline = await call("/api/settings", env);
    expect((baseline.body.preferences as { maxToolCalls: number }).maxToolCalls).toBe(7);
    const payload = { defaultModel: "openai/model", notesEnabled: false, webEnabled: false,
      temperature: 0.4, maxTokens: 2048, maxToolCalls: 11, systemInstructions: "" };
    expect((await call("/api/settings", env, { method: "PATCH", body: JSON.stringify(payload) })).response.status).toBe(400);
    payload.maxToolCalls = 10;
    const saved = await call("/api/settings", env, { method: "PATCH", body: JSON.stringify(payload) });
    expect(saved.response.status).toBe(200);
    expect((saved.body.preferences as { maxToolCalls: number }).maxToolCalls).toBe(10);
    expect(db.preferences.get("email:owner@example.com")?.max_tool_calls).toBe(10);
  });

  it("does not expose stored credentials and scopes their status to the owner", async () => {
    const secret = "sk-openrouter-test-secret";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [{ id: "provider/model", name: "Model", context_length: 32000, pricing: { prompt: "0.1", completion: "0.2" } }] })));
    await call("/api/settings/credentials/openrouter", makeEnv(), { method: "POST", body: JSON.stringify({ key: secret }) });
    await call("/api/settings/credentials/openrouter/test", makeEnv(), { method: "POST", body: "{}" });
    const owner = await call("/api/settings/credentials", makeEnv());
    expect(JSON.stringify(owner.body)).not.toContain(secret);
    expect(JSON.stringify(owner.body)).toContain("••••••••");
    const otherOwner = await call("/api/settings/credentials", makeEnv("other@example.com"));
    expect((otherOwner.body.credentials as { openrouter: { configured: boolean } }).openrouter.configured).toBe(false);

    const catalog = await call("/api/settings/models");
    expect(catalog.response.status).toBe(200);
    expect(JSON.stringify(catalog.body)).not.toContain(secret);
    expect((catalog.body.models as Array<{ id: string }>)[0]?.id).toBe("provider/model");
  });

  it("preserves the active key when candidate verification fails, then promotes a valid one", async () => {
    let providerAccepts = true;
    const fetchMock = vi.fn(async () => new Response(null, { status: providerAccepts ? 200 : 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const env = makeEnv();
    await call("/api/settings/credentials/openrouter", env, { method: "POST", body: JSON.stringify({ key: "active-key" }) });
    expect((await call("/api/settings/credentials/openrouter/test", env, { method: "POST", body: "{}" })).response.status).toBe(200);
    const activeBefore = db.credentials.get("email:owner@example.com:openrouter")?.active_ciphertext;

    providerAccepts = false;
    await call("/api/settings/credentials/openrouter", env, { method: "POST", body: JSON.stringify({ key: "invalid-key" }) });
    expect((await call("/api/settings/credentials/openrouter/test", env, { method: "POST", body: "{}" })).response.status).toBe(422);
    expect(db.credentials.get("email:owner@example.com:openrouter")?.active_ciphertext).toBe(activeBefore);
    expect(db.credentials.get("email:owner@example.com:openrouter")?.pending_ciphertext).toBeNull();

    providerAccepts = true;
    await call("/api/settings/credentials/openrouter", env, { method: "POST", body: JSON.stringify({ key: "replacement-key" }) });
    expect((await call("/api/settings/credentials/openrouter/test", env, { method: "POST", body: "{}" })).response.status).toBe(200);
    expect(db.credentials.get("email:owner@example.com:openrouter")?.active_ciphertext).not.toBe(activeBefore);
    expect(db.credentials.get("email:owner@example.com:openrouter")?.pending_ciphertext).toBeNull();
  });

  it("rejects unauthenticated requests and never falls back after deleting a key", async () => {
    const unauthenticated = await worker.fetch(new Request("https://app.example/api/settings"), makeEnv(), { waitUntil() {} });
    expect(unauthenticated.status).toBe(401);
    const env = makeEnv();
    await call("/api/settings/credentials/openrouter", env, { method: "POST", body: JSON.stringify({ key: "candidate" }) });
    await call("/api/settings/credentials/openrouter/test", env, { method: "POST", body: "{}" });
    await call("/api/settings/credentials/openrouter", env, { method: "DELETE" });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const chat = await call("/api/chat", env, { method: "POST", body: JSON.stringify({ conversationId: "missing", content: "hello" }) });
    expect(chat.response.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
