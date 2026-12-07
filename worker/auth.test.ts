import { describe, expect, it } from "vitest";
import { authenticate } from "./auth";
import type { Env } from "./types";

const env = {
  ACCESS_ALLOWED_EMAIL: "notes@example.com",
  APP_ENV: "development",
  DEV_AUTH_EMAIL: "notes@example.com"
} as Env;

describe("Access identity middleware", () => {
  it("permits the explicitly configured local development identity", async () => {
    const result = await authenticate(new Request("http://localhost/api/bootstrap"), env);
    expect(result).toEqual({ ownerId: "email:notes@example.com", email: "notes@example.com", sessionKey: "dev:notes@example.com" });
  });

  it("does not allow the local bypass on a non-local host", async () => {
    const result = await authenticate(new Request("https://notes.example.com/api/bootstrap"), env);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(401);
  });

  it("rejects a local development email that is not on the allowlist", async () => {
    const result = await authenticate(new Request("http://localhost/api/bootstrap"), { ...env, DEV_AUTH_EMAIL: "other@example.com" });
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(401);
  });
});
