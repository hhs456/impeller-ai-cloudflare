import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Env, Identity } from "./types";

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function unauthorized() {
  return new Response(JSON.stringify({ error: "Access 驗證失敗，請重新登入。" }), {
    status: 401,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

async function fingerprint(value: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function authenticate(request: Request, env: Env): Promise<Identity | Response> {
  const allowedEmail = env.ACCESS_ALLOWED_EMAIL?.trim().toLowerCase();
  if (!allowedEmail || allowedEmail.includes("REPLACE_WITH")) return unauthorized();

  const url = new URL(request.url);
  const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1" || url.hostname === "[::1]";
  if (env.APP_ENV === "development" && isLocal && env.DEV_AUTH_EMAIL?.trim().toLowerCase() === allowedEmail) {
    return { ownerId: `email:${allowedEmail}`, email: allowedEmail, sessionKey: `dev:${allowedEmail}` };
  }

  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  const teamDomain = env.ACCESS_TEAM_DOMAIN?.replace(/\/$/, "");
  if (!token || !teamDomain || !env.ACCESS_AUD || env.ACCESS_AUD.includes("REPLACE_WITH")) return unauthorized();

  try {
    const issuer = teamDomain;
    const jwksUrl = env.ACCESS_JWKS_URL ?? `${teamDomain}/cdn-cgi/access/certs`;
    let jwks = jwksCache.get(jwksUrl);
    if (!jwks) {
      jwks = createRemoteJWKSet(new URL(jwksUrl));
      jwksCache.set(jwksUrl, jwks);
    }
    const { payload } = await jwtVerify(token, jwks, { issuer, audience: env.ACCESS_AUD });
    const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
    if (!email || email !== allowedEmail || typeof payload.sub !== "string") return unauthorized();
    return { ownerId: payload.sub, email, sessionKey: await fingerprint(token) };
  } catch {
    return unauthorized();
  }
}
