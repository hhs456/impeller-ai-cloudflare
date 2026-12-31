import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { useNavigation } from "./useNavigation";

function setup(accept: boolean, workspace = "") {
  const saved = { temperature: 0.5 };
  const state = {
    settingsOpen: true, settingsBusy: false, settingsDraft: { temperature: 1 },
    bootstrap: { settings: { preferences: saved }, workspaces: [] },
    workspaceIdRef: { current: workspace }, navigationSequenceRef: { current: 0 },
    dialogs: { confirm: vi.fn(async () => accept) },
    setSettingsDraft: vi.fn(), setCredentialKeys: vi.fn(), setSettingsOpen: vi.fn(),
    flushWorkspaceViewState: vi.fn(), discardActiveChat: vi.fn()
  };
  const guards = { guardDraft: vi.fn(async () => () => true), guardTagDraft: vi.fn(async () => true) };
  let nav!: ReturnType<typeof useNavigation>;
  function Harness() {
    nav = useNavigation(...([state, {}, guards] as unknown as Parameters<typeof useNavigation>));
    return null;
  }
  renderToStaticMarkup(<Harness />);
  return { nav, state, saved, guards };
}

it("首頁同路徑返回時取消捨棄會留下偏好，確認後清除草稿", async () => {
  const { nav, state, saved } = setup(false);
  expect(await nav.navigateWorkspace("", "pop")).toBe(false);
  expect(state.setSettingsOpen).not.toHaveBeenCalled();
  expect(state.setSettingsDraft).not.toHaveBeenCalled();
  state.dialogs.confirm.mockResolvedValue(true);
  expect(await nav.closeSettings()).toBe(true);
  expect(state.setSettingsDraft).toHaveBeenCalledWith(saved);
  expect(state.setSettingsOpen).toHaveBeenCalledWith(false);
});

it("從工作區點首頁仍檢查筆記與標籤，拒絕捨棄偏好不切換", async () => {
  const { nav, state, guards } = setup(false, "demo");
  await nav.switchWorkspace("");
  expect(guards.guardDraft).toHaveBeenCalled();
  expect(guards.guardTagDraft).toHaveBeenCalled();
  expect(state.dialogs.confirm).toHaveBeenCalled();
  expect(state.discardActiveChat).not.toHaveBeenCalled();
});
