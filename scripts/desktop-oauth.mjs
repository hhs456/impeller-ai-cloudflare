import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export function desktopOAuth(env, path = env.IMPELLER_GOOGLE_DESKTOP_JSON ||
    resolve(import.meta.dirname, "../../../ImpellerAI-Secrets/google-desktop-pages.json")) {
  const id = "IMPELLER_GOOGLE_DESKTOP_ID";
  const secretEnvName = "IMPELLER_GOOGLE_DESKTOP_SECRET";
  if (env[id] && env[secretEnvName]) return env;
  if (env[id] || env[secretEnvName]) throw new Error("Google desktop OAuth requires both environment values");
  if (!env.IMPELLER_GOOGLE_DESKTOP_JSON && !existsSync(path)) return env;
  try {
    const { client_id, client_secret, project_id } = JSON.parse(readFileSync(path, "utf8")).installed;
    if (typeof client_id !== "string" || !client_id.endsWith(".apps.googleusercontent.com") ||
        typeof client_secret !== "string" || !client_secret.trim()) throw new Error();
    return { ...env, [id]: client_id, [secretEnvName]: client_secret,
      IMPELLER_DRIVE_PROJECT: typeof project_id === "string" && path === resolve(import.meta.dirname, "../../../ImpellerAI-Secrets/google-desktop-pages.json") ? project_id : "" };
  } catch {
    throw new Error("Invalid Google desktop OAuth JSON. Check the installed client configuration.");
  }
}
