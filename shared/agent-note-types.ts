export type SimilarNoteCandidate = { id: string; path: string; title: string; version: number; score: number };
export type SimilarNoteSearch =
  | { status: "clear" }
  | { status: "similar"; candidates: SimilarNoteCandidate[]; hasMore: boolean }
  | { status: "unavailable"; reason: "unindexed-notes"; pendingCount: number }
  | { status: "unavailable"; reason: "embedding-unavailable" | "search-unavailable" };
