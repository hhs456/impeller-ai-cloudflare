import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runRestore } from "./restore-backup";
import { requestBackup, requestPreview } from "./useBackupRestore";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

it("keeps preview native-only and treats picker cancellation as empty", async () => {
  vi.stubEnv("MODE", "production");
  expect(await requestPreview()).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  vi.stubEnv("MODE", "native");
  invoke.mockResolvedValueOnce(null);
  expect(await requestPreview()).toBeNull();
  expect(invoke.mock.calls).toEqual([["preview_backup"]]);
});

it("discards only the selected preview without forwarding its metadata", async () => {
  invoke.mockResolvedValueOnce({ id: "one", notes: 4, schema: 12 });
  const preview = await requestPreview();
  expect(preview?.data).toEqual({ notes: 4, schema: 12 });
  await preview?.discard();
  expect(invoke.mock.calls).toEqual([
    ["preview_backup"],
    ["discard_backup_preview", { id: "one" }]
  ]);
});

it("never returns a preview after failed validation", async () => {
  invoke.mockRejectedValueOnce("invalid_backup");
  await expect(requestPreview()).rejects.toBe("invalid_backup");
  expect(invoke).toHaveBeenCalledTimes(1);
});

beforeEach(() => {
  vi.stubEnv("MODE", "native");
  invoke.mockReset();
});
afterEach(() => { vi.unstubAllEnvs(); });

it("does not prompt on web or invoke before confirmation", async () => {
  const confirm = vi.fn().mockResolvedValue(false);
  vi.stubEnv("MODE", "production");
  expect(await requestBackup(confirm)).toBeNull();
  expect(confirm).not.toHaveBeenCalled();
  vi.stubEnv("MODE", "native");
  expect(await requestBackup(confirm)).toBeNull();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
    description: expect.stringContaining("所有工作區"),
    note: expect.stringMatching(/未加密.*解除安裝.*遺失/)
  }));
  expect(invoke).not.toHaveBeenCalled();
});

it("uses a parameterless native picker and only reports explicit success", async () => {
  invoke.mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce(null);
  const confirm = async () => true;
  expect(await requestBackup(confirm)).toBeNull();
  expect(invoke).toHaveBeenCalledWith("export_backup");
  expect((await requestBackup(confirm))?.tone).toBe("success");
  expect((await requestBackup(confirm))?.tone).toBe("error");
});

it.each([
  ["space", "空間不足"], ["permission", "權限"], ["partial_file", "請勿用它還原"],
  ["exists", "同名"], ["picker", "選擇器"], ["private/path", "重新備份"]
])("explains %s without exposing raw errors", async (code, message) => {
  invoke.mockRejectedValueOnce(code);
  const result = await requestBackup(async () => true);
  expect(result?.tone).toBe("error");
  expect(result?.detail).toContain(message);
  expect(result?.detail).not.toContain(code);
});

it("keeps unsupported platforms preview-only and sends only the native preview ID", async () => {
  invoke.mockResolvedValueOnce({ id: "android", canRestore: false });
  expect((await requestPreview())?.restore).toBeUndefined();
  invoke.mockResolvedValueOnce({ id: "windows", canRestore: true, notes: 4 });
  const preview = await requestPreview();
  expect(preview?.data).toEqual({ notes: 4 });
  expect(await runRestore(async () => null, preview!.restore!)).toBe("blocked");
  expect(invoke).toHaveBeenCalledTimes(2);
  const release = vi.fn();
  invoke.mockResolvedValueOnce("cancelled");
  expect(await runRestore(async () => ({ release }), preview!.restore!)).toBe("cancelled");
  expect(invoke).toHaveBeenLastCalledWith("restore_backup", { id: "windows" });
  expect(release).toHaveBeenCalledOnce();
});

it("releases on safe failure but stays frozen on replacement or lost IPC", async () => {
  const release = vi.fn();
  const prepare = async () => ({ release });
  expect(await runRestore(prepare, async () => "restart_required")).toBe("restart");
  expect(await runRestore(prepare, async () => true)).toBe("unknown");
  expect(await runRestore(prepare, async () => { throw "database_offline"; })).toBe("unknown");
  expect(await runRestore(prepare, async () => { throw Error("lost"); })).toBe("unknown");
  expect(release).not.toHaveBeenCalled();
  expect(await runRestore(prepare, async () => { throw "restore_failed"; })).toBe("restore_failed");
  expect(release).toHaveBeenCalledOnce();
});
