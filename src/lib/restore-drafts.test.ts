import { expect, it } from "vitest";
import { restoreDraftBlockers } from "./restore-drafts";

const saved = {
  defaultModel: "test", notesEnabled: false, webEnabled: false, temperature: 0,
  maxTokens: 10, maxToolCalls: 1, systemInstructions: ""
};
const clean = {
  dirty: false, saveState: "saved", tagDirty: false, tagSaving: false, tagEditConflict: false,
  settingsDraft: { ...saved }, settingsBusy: false, credentialBusy: "",
  credentialKeys: { openrouter: "", tavily: "" }, chatInput: ""
} as const;

it("reports concurrent drafts without exposing text or treating whitespace as empty", () => {
  const draft = { ...clean, dirty: true, tagDirty: true, chatInput: " ",
    settingsDraft: { ...saved, systemInstructions: "private" } };
  expect(restoreDraftBlockers(draft, saved)).toEqual(["筆記", "標籤", "設定", "聊天"]);
  expect(draft.settingsDraft.systemInstructions).toBe("private");
  expect(restoreDraftBlockers(clean, saved)).toEqual([]);
});

it.each(["saving", "blocked", "conflict", "error"] as const)("keeps %s notes blocked", saveState => {
  expect(restoreDraftBlockers({ ...clean, saveState }, saved)).toEqual(["筆記"]);
});

it("keeps pending saves and tag conflicts visible", () => {
  expect(restoreDraftBlockers({ ...clean, tagSaving: true, settingsBusy: true }, saved)).toEqual(["標籤", "設定"]);
  expect(restoreDraftBlockers({ ...clean, tagEditConflict: true }, saved)).toEqual(["標籤"]);
});

it("fails closed on missing settings and never returns credential values", () => {
  expect(restoreDraftBlockers(clean)).toEqual(["設定"]);
  expect(restoreDraftBlockers({ ...clean, settingsDraft: null }, saved)).toEqual(["設定"]);
  for (const provider of ["openrouter", "tavily"] as const) {
    expect(restoreDraftBlockers({ ...clean, credentialBusy: provider }, saved)).toEqual(["設定"]);
    const credentialKeys = { ...clean.credentialKeys, [provider]: "private" };
    expect(restoreDraftBlockers({ ...clean, credentialKeys }, saved)).toEqual(["設定"]);
  }
});
