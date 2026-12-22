import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requestBackup } from "./useBackupRestore";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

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
