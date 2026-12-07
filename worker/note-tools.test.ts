import { describe, expect, it } from "vitest";
import { extractExplicitNoteReference, isNextNoteOffset, matchNoteReference, sliceNoteChunk } from "./note-tools";

describe("Agent note tools", () => {
  it("matches only unique exact title, path, or ID references", () => {
    const notes = [{ id: "a", path: "Plan.md", title: "Plan" }, { id: "b", path: "Archive/Plan.md", title: "Plan" }];
    expect(matchNoteReference(notes, "Plan").status).toBe("ambiguous");
    expect(matchNoteReference(notes, "plan.md")).toMatchObject({ status: "found", note: { id: "a" } });
    expect(matchNoteReference(notes, "unknown").status).toBe("not_found");
  });

  it("returns bounded sequential chunks with explicit completion metadata", () => {
    const body = "x".repeat(14000);
    const first = sliceNoteChunk(body);
    const second = sliceNoteChunk(body, first.nextOffset);
    expect(first).toMatchObject({ offset: 0, nextOffset: 6000, totalLength: 14000, complete: false });
    expect(second).toMatchObject({ offset: 6000, nextOffset: 12000, complete: false });
    expect(sliceNoteChunk(body, second.nextOffset).complete).toBe(true);
    const progress = { nextOffset: first.nextOffset, totalLength: body.length, version: 1 };
    expect(isNextNoteOffset(progress, first.nextOffset)).toBe(true);
    expect(isNextNoteOffset(progress, 0)).toBe(false);
  });

  it("extracts a specific note target from an explicit read request", () => {
    expect(extractExplicitNoteReference("請調閱 X 筆記全文")).toBe("X");
    expect(extractExplicitNoteReference("查看 Plan.md 原文")).toBe("Plan.md");
    expect(extractExplicitNoteReference("請修改這篇筆記")).toBe("");
  });
});
