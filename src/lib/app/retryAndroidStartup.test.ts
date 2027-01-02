import { afterEach, expect, it, vi } from "vitest";
import { retryAndroidStartup } from "./retryAndroidStartup";

afterEach(() => vi.unstubAllGlobals());

it("only reloads a failed Android cold start once", () => {
  const reload = vi.fn();
  const storage = new Map<string, string>();
  vi.stubGlobal("window", { location: { reload } });
  vi.stubGlobal("sessionStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
  const navigation = { type: "navigate" };
  vi.stubGlobal("performance", { getEntriesByType: () => [navigation] });
  vi.stubGlobal("navigator", { userAgent: "Windows" });
  expect(retryAndroidStartup()).toBe(false);
  vi.stubGlobal("navigator", { userAgent: "Android" });
  navigation.type = "reload";
  expect(retryAndroidStartup()).toBe(false);
  navigation.type = "navigate";
  expect(retryAndroidStartup()).toBe(true);
  expect(retryAndroidStartup()).toBe(false);
  expect(reload).toHaveBeenCalledTimes(1);
});

it("keeps the manual fallback when storage is unavailable", () => {
  vi.stubGlobal("navigator", { userAgent: "Android" });
  vi.stubGlobal("performance", { getEntriesByType: () => [{ type: "navigate" }] });
  vi.stubGlobal("sessionStorage", { getItem: () => { throw new Error("unavailable"); } });
  expect(retryAndroidStartup()).toBe(false);
});
