export type Theme = "dark" | "light";

export const THEME_STORAGE_KEY = "impeller.theme";

const THEME_COLORS: Record<Theme, string> = {
  dark: "#0a100e",
  light: "#f1f0ea"
};

export function readTheme(): Theme {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "dark" || stored === "light") return stored;
  } catch {
    // Storage can be blocked in private mode; fall back to the product default.
  }
  return "dark";
}

export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = THEME_COLORS[theme];
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore unavailable storage so the toggle still works within the session.
  }
}

export function readStoredNumber(key: string, fallback: number, min: number, max: number) {
  try {
    const value = Number(window.localStorage.getItem(key));
    if (Number.isFinite(value) && value >= min && value <= max) return value;
  } catch {
    // Ignore unavailable storage.
  }
  return fallback;
}

export function writeStoredNumber(key: string, value: number) {
  try {
    window.localStorage.setItem(key, String(Math.round(value)));
  } catch {
    // Ignore unavailable storage.
  }
}
