import { expect, it, vi } from "vitest";
import { runSemanticBatch } from "./semantic-batch";

it("pauses after the active note and resumes from saved coverage", async () => {
  let status = { enabled: true, model: "mock", indexed: 1, total: 4 };
  const next = vi.fn(async () => ({ ...status, indexed: status.indexed + 1 }));
  const update = (s: typeof status) => { status = s; };
  await runSemanticBatch(status, next, update, () => status.indexed === 2);
  expect(next).toHaveBeenCalledTimes(1);
  await runSemanticBatch(status, next, update, () => false);
  expect(next).toHaveBeenCalledTimes(3);
  expect(status.indexed).toBe(4);
});

it("stops on provider failure without retrying", async () => {
  const next = vi.fn(async () => { throw Error("offline"); });
  await expect(runSemanticBatch({ enabled: true, model: "mock", indexed: 0, total: 4 },
    next, vi.fn(), () => false)).rejects.toThrow("offline");
  expect(next).toHaveBeenCalledTimes(1);
});
