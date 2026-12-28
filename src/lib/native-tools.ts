import { isAgentWriteTool } from "../../worker/agent-actions";
import { TOOL_CATALOG } from "../../worker/capabilities";

const text = { type: "string", minLength: 1, maxLength: 500 };
export function isNativeWriteTool(name: string) {
  return name === "batch_move_notes" || name === "manage_folder" || isAgentWriteTool(name);
}

const number = { type: "integer", minimum: 1 };

function noteTool(name: string, label: string, description: string, properties: Record<string, unknown>, required = Object.keys(properties)) {
  return {
    capability: "notes" as const, type: "function" as const, label,
    function: { name, description: (isNativeWriteTool(name) ? "須有明確指令及逐次核准。" : "唯讀。") + "限目前工作區。" + description,
      parameters: { type: "object", properties, required, additionalProperties: false } }
  };
}

// SQLite-only tools must not be advertised by the web Worker.
export const nativeTools: typeof TOOL_CATALOG = {
  ...TOOL_CATALOG,
  batch_move_notes: noteTool("batch_move_notes", "批次移動筆記",
    "以最新 ID、版本將 1 至 20 篇筆記移至同一目錄。保留檔名，根目錄用空字串。衝突整批取消。",
    { items: { type: "array", minItems: 1, maxItems: 20, items: { type: "object",
      properties: { id: text, version: number }, required: ["id", "version"], additionalProperties: false } },
      destination: { type: "string" } }),
  manage_folder: noteTool("manage_folder", "管理資料夾",
    "path 為資料夾路徑。Create 新增，Move 另給 destination 父目錄（根用空字串），Rename 另給 name 新名稱，RemoveEmpty 僅刪空目錄。保留子目錄，最多 20 篇、50 個明確目錄。",
    { action: { type: "string", enum: ["Create", "Move", "Rename", "RemoveEmpty"] },
      path: text, destination: { type: "string" }, name: text }, ["action", "path"]),
  list_note_history: noteTool("list_note_history", "查詢筆記歷程",
    "每頁最多 30 筆，hasMore 時用最後一筆 id 作 before。", { noteId: text, before: text }, ["noteId"]),
  read_note_history: noteTool("read_note_history", "閱讀歷史版本",
    "entryId 取自歷程 id，next 非空時以該 byte offset 續讀。明示為舊版，勿當作現況。還原只教手動操作。",
    { noteId: text, entryId: text, offset: { type: "integer", minimum: 0 } }, ["noteId", "entryId"]),
  get_local_status: noteTool("get_local_status", "查詢本機狀態",
    "查本區向量覆蓋、對話設定模型及已記錄用量、裝置上次手動同步紀錄。無法核實雲端、備份或密鑰。", {}),
  search_notes_keyword: noteTool("search_notes_keyword", "關鍵字搜尋筆記",
    "以字面關鍵字查標題、路徑和正文，不用向量。最多五篇，取 results[].id 作 noteId。", { query: text }),
  search_notes_by_tag: noteTool("search_notes_by_tag", "依標籤搜尋筆記",
    "以單一標籤正名或別名精確查找，最多五篇。索引未就緒不能推論無結果。", { tag: text }),
  get_note_outline: noteTool("get_note_outline", "取得筆記大綱",
    "讀取前 100 個 Markdown # 標題與層級，行號從 1 起。記下 version 和 line，空大綱可改用 read_note。", { noteId: text }),
  read_note_section: noteTool("read_note_section", "讀取筆記章節",
    "用大綱的版本與標題行號讀取該節和子節，最多 8000 字。過期重取大綱，truncated 時說明不完整，依 citation 引用。",
    { noteId: text, version: number, line: number })
};
