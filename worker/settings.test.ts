import { describe, expect, it } from "vitest";
import { decryptCredential, encryptCredential, isModelId, parsePreferences } from "./settings";

const masterKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/=+$/g, "");

describe("user settings validation", () => {
  const preferences = {
    defaultModel: "vendor/model:free",
    notesEnabled: true,
    webEnabled: false,
    temperature: 0.4,
    maxTokens: 2048,
    maxToolCalls: 7,
    systemInstructions: "請簡潔回答"
  };

  it("accepts valid model IDs and preferences but rejects invalid ranges", () => {
    expect(isModelId(preferences.defaultModel)).toBe(true);
    expect(isModelId("bad model")).toBe(false);
    expect(parsePreferences(preferences)).toEqual(preferences);
    expect(parsePreferences({ ...preferences, temperature: 2.1 })).toBeNull();
    expect(parsePreferences({ ...preferences, maxTokens: 8193 })).toBeNull();
    expect(parsePreferences({ ...preferences, maxToolCalls: 0 })).toBeNull();
    expect(parsePreferences({ ...preferences, maxToolCalls: 11 })).toBeNull();
    expect(parsePreferences({ ...preferences, systemInstructions: "x".repeat(4001) })).toBeNull();
  });
});

describe("encrypted provider credentials", () => {
  it("round-trips with unique nonces and owner/provider authenticated data", async () => {
    const first = await encryptCredential(masterKey, "owner-a", "openrouter", "sk-secret-value");
    const second = await encryptCredential(masterKey, "owner-a", "openrouter", "sk-secret-value");
    expect(first.nonce).not.toBe(second.nonce);
    expect(await decryptCredential(masterKey, "owner-a", "openrouter", first.ciphertext, first.nonce)).toBe("sk-secret-value");
    await expect(decryptCredential(masterKey, "owner-b", "openrouter", first.ciphertext, first.nonce)).rejects.toThrow("無法解密");
    await expect(decryptCredential(masterKey, "owner-a", "tavily", first.ciphertext, first.nonce)).rejects.toThrow("無法解密");
  });

  it("rejects a wrong master key and tampered ciphertext", async () => {
    const encrypted = await encryptCredential(masterKey, "owner-a", "tavily", "tvly-secret");
    const wrongKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/=+$/g, "");
    await expect(decryptCredential(wrongKey, "owner-a", "tavily", encrypted.ciphertext, encrypted.nonce)).rejects.toThrow("無法解密");
    const tampered = `${encrypted.ciphertext.slice(0, -1)}${encrypted.ciphertext.endsWith("A") ? "B" : "A"}`;
    await expect(decryptCredential(masterKey, "owner-a", "tavily", tampered, encrypted.nonce)).rejects.toThrow("無法解密");
  });
});
