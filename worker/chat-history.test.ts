import { describe, expect, it } from "vitest";
import { noteRetrievalLimits } from "./index";

describe("note retrieval limits", () => {
  it("uses two graph layers and ten excerpts only when note search is enabled", () => {
    expect(noteRetrievalLimits(true, true)).toEqual({ layers: 2, noteLimit: 10 });
    expect(noteRetrievalLimits(true, false)).toEqual({ layers: 0, noteLimit: 10 });
    expect(noteRetrievalLimits(false, true)).toEqual({ layers: 0, noteLimit: 0 });
    expect(noteRetrievalLimits(false, false)).toEqual({ layers: 0, noteLimit: 0 });
  });
});
