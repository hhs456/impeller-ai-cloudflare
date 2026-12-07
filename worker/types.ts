export interface Env {
  DB: D1Database;
  AI: Ai;
  NOTE_INDEX: VectorizeIndex;
  ASSETS: Fetcher;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  ACCESS_ALLOWED_EMAIL: string;
  ACCESS_JWKS_URL?: string;
  APP_ENV?: string;
  DEV_AUTH_EMAIL?: string;
  USER_SETTINGS_ENCRYPTION_KEY?: string;
  OPENROUTER_REFERER?: string;
}

export interface Identity {
  ownerId: string;
  email: string;
  sessionKey?: string;
}

export interface AppContext {
  waitUntil(promise: Promise<unknown>): void;
}
