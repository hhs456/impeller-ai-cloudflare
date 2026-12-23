import { expect, it, vi } from "vitest";
import { apiResponse } from "./api";
import { createRestoreWork, restoreWork } from "./restore-work";
import "./native-api";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));

it("refuses overlapping work until the last job settles, including failures", async () => {
  const gate = createRestoreWork();
  let finish!: () => void;
  const first = gate.run(() => new Promise<void>(resolve => { finish = resolve; }));
  await expect(gate.run(async () => { throw Error("failed"); })).rejects.toThrow("failed");
  expect(await gate.prepare(() => false)).toBeNull();
  finish();
  await first;
  expect(gate.busy()).toBe(false);
});

it("rejects concurrent preparation and ignores stale releases", async () => {
  const gate = createRestoreWork();
  const check = gate.prepare(() => false);
  expect(await gate.prepare(() => false)).toBeNull();
  const first = await check;
  first!.release();
  const second = await gate.prepare(() => false);
  first!.release();
  expect(gate.frozen()).toBe(true);
  second!.release();
  expect(gate.frozen()).toBe(false);
});

it("blocks delayed writes, indexing and chat without queuing IPC", async () => {
  const hold = await restoreWork.prepare(() => false);
  try {
    await expect(apiResponse("/api/notes/n", { method: "PUT" })).rejects.toThrow("還原");
    await expect(apiResponse("/api/workspaces/w/tags")).rejects.toThrow("還原");
    await expect(apiResponse("/api/chat", { method: "POST", body: "{}" })).rejects.toThrow("還原");
  } finally {
    hold!.release();
  }
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockResolvedValueOnce({ status: 200, body: {} });
  expect((await apiResponse("/api/bootstrap")).ok).toBe(true);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("holds a cancelled stream until native generation actually exits", async () => {
  let finish!: () => void;
  invoke.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(undefined);
  const response = await apiResponse("/api/chat", { method: "POST", body: '{"requestId":"test"}' });
  await response.body!.cancel();
  expect(await restoreWork.prepare(() => false)).toBeNull();
  finish();
  await Promise.resolve();
  expect(restoreWork.busy()).toBe(false);
});

it("waits for the tool reply even when the stream has already closed", async () => {
  let finish!: () => void;
  invoke.mockImplementationOnce(async (_command, { onEvent }) => {
    const payload = {
      requestId: "test", toolCallId: "tool", conversation: {},
      toolCall: { id: "tool", name: "get_ui_guide", arguments: "{}" }
    };
    onEvent.onmessage("event: native_tool_call\ndata: " + JSON.stringify(payload) + "\n\n");
  }).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const response = await apiResponse("/api/chat", { method: "POST", body: '{"requestId":"test"}' });
  await response.text();
  expect(invoke).toHaveBeenLastCalledWith("native_tool_result", expect.objectContaining({ toolCallId: "tool" }));
  expect(await restoreWork.prepare(() => false)).toBeNull();
  finish();
  await vi.waitFor(() => expect(restoreWork.busy()).toBe(false));
});

it("releases the sync blocker after a lost credential callback without clearing other work", async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const other = restoreWork.run(() => new Promise<void>(resolve => { finish = resolve; }));
  try {
    invoke.mockReset().mockImplementationOnce(() => new Promise(() => {}));
    const response = apiResponse("/api/settings/credentials/openrouter/test", { method: "POST", body: "{}" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await response).status).toBe(504);
    expect(restoreWork.busy()).toBe(true);
  } finally {
    finish();
    await other;
    vi.useRealTimers();
  }
  const lease = await restoreWork.prepare(() => false);
  expect(lease).not.toBeNull();
  lease?.release();
});
