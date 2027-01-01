import { expect, it, vi } from "vitest";
import JSZip from "jszip";
import { bindAppActions } from "./native-app-actions";
import { TOOL_CATALOG } from "../../shared/capabilities";
import { handleNativeToolCall, nativeAgentImportHandoffResponse } from "./native-agent";

const { invoke, api } = vi.hoisted(() => ({ invoke: vi.fn(), api: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./api", () => ({ apiResponse: api }));

const note = { id: "n", workspace_id: "w", path: "A.md", title: "A", version: 1, body: "private" };
const proposal = { proposalId: "p", noteId: "n", base: "private", body: "edit", version: 1 };
const ws = { workspaceId: "w" };
const message = { conversationId: "c", messageId: "m" };
const tools: Record<string, object> = {
  get_ui_guide: { query: "notes.rename" }, list_workspace_notes: ws, list_workspaces: {}, list_conversations: ws,
  read_note: { note: "n" }, search_web: { query: "example" }, export_workspace: { ...ws, format: "notes_zip" },
  create_workspace: { name: "Demo" }, update_workspace: { ...ws, name: "Demo2" },
  create_conversation: ws, update_conversation: { conversationId: "c", title: "Demo" },
  update_ai_preferences: { temperature: 1 }, select_answer_variant: { ...message, answerId: "a" },
  edit_user_message: { ...message, content: "edit" }, rollback_user_message: message,
  propose_note_edit: { instruction: "修改筆記" }, apply_note_edit: { proposalId: "p", noteId: "n", expectedVersion: 1 },
  create_note: { ...ws, path: "B.md" }, rename_note: { ...ws, note: "n", newPath: "B.md" },
  transfer_notes: { sourceWorkspaceId: "w", targetWorkspaceId: "x", noteIds: ["n"], notePaths: ["A.md"],
    expectedVersions: [1], mode: "copy", expectedConflicts: [] }
};
const request = "建立工作區與對話，修改全域設定，編輯訊息，選取回答版本，回退訊息，建立筆記，修改筆記，套用提案，筆記改名，複製筆記，匯入 ZIP";
async function call(name: string, actionApproved = false, args = tools[name], userContent = request, fileHandoffId?: string) {
  api.mockImplementation(async () => Response.json({
    notes: [note], tags: [], workspace: { name: "Demo" }, workspaces: Array.from({length:51}, (_,i) => ({id:String(i)})),
    conversations: [{ workspace_id: "w" }], messages: [{ proposal_json: JSON.stringify(proposal) }]
  }));
  invoke.mockImplementation(async () => ({ content: "web", sources: [{}], proposal }));
  await handleNativeToolCall({ requestId: "req", toolCallId: name, conversationId: "c", targetMessageId: "m",
    conversation: { workspace_id: "w", notes_enabled: 1, web_enabled: 1, note_id: "n" },
    userContent, actionApproved, fileHandoffId, toolCall: { id: name, name, arguments: JSON.stringify(args) } });
  const last = invoke.mock.calls.at(-1)!;
  expect(last[0]).toBe("native_tool_result");
  return last[1].result;
}

it("tracks all common schemas including Rust search and ZIP handoffs", () => {
  expect([...Object.keys(tools), "search_notes", "preview_import", "import_notes"].sort()).toEqual(Object.keys(TOOL_CATALOG).sort());
});
it.each(Object.keys(tools))("%s dispatches through the renderer bridge", async name => {
  const result = await call(name);
  const direct = ["list_workspace_notes","list_conversations","list_workspaces","get_ui_guide","read_note","search_web","export_workspace"];
  if (direct.includes(name)) {
    expect(result.content).toBeTruthy();
    expect(["失敗","參數無效","不支援"]).not.toContain(result.toolEvent.status);
    if (name === "list_workspace_notes") expect(result.content).not.toContain("private");
    if (name === "list_workspaces") {
      const cursor = JSON.parse(result.content).nextCursor;
      expect(JSON.parse((await call(name,false,{ cursor })).content).workspaces).toEqual([{ id: "50" }]);
    }
    return;
  }
  expect(result.pause?.kind, result.content).toBe("action");
  const approved = await call(name, true);
  if (["rename_note","transfer_notes","create_note"].includes(name)) {
    expect(approved.stateChanged).toBeUndefined();
    expect((await call(name,false,tools[name],"如何操作筆記？")).pause).toBeUndefined();
  } else if (name === "propose_note_edit") expect(approved.proposal).toEqual(proposal);
  else expect(approved.stateChanged, approved.content).toBe(true);
});

it.each([
  ["propose_note_edit", "可以幫我把第二段寫得更口語嗎？"],
  ["transfer_notes", "能不能把這篇放到研究工作區？"],
  ["rename_note", "請放到研究/草稿.md"]
])("%s accepts natural requests for review only", async (name, text) => {
  const result = await call(name, false, tools[name], text);
  expect(result.pause?.kind).toBe("action");
  expect(result.stateChanged).toBeUndefined();
  expect(result.proposal).toBeUndefined();
  expect((await call(name, false, tools[name], "如何操作筆記？")).pause).toBeUndefined();
});

it("binds proposal review to the active anchor", async () => {
  const args = { instruction: "分成三段", target: "other" };
  expect((await call("propose_note_edit", false, args, "分成三段")).pause).toBeUndefined();
  const review = await call("propose_note_edit", false, { ...args, target: "n" }, "分成三段");
  expect(review.pause.payload.target).toContain("分成三段");
  expect(review.pause.payload.impact).toContain("另外套用");
});

it("rejects a stale proposal version before review and apply", async () => {
  for (const approved of [false,true]) {
    const result = await call("apply_note_edit",approved,{ ...tools.apply_note_edit, expectedVersion: 2 });
    expect(result.pause).toBeUndefined();
    expect(result.stateChanged).toBeUndefined();
  }
});

it("previews ZIP conflicts without content and only imports the bound plan", async () => {
  const bytes = await new JSZip().file("A.md","replacement").file("B.md","new").generateAsync({type:"arraybuffer"});
  const response = await nativeAgentImportHandoffResponse("/api/workspaces/w/agent-import-handoffs",new File([bytes],"demo.zip"));
  const { handoffId, fileName, fileHash } = await response!.json();
  const args = { ...ws, handoffId, fileName, fileHash };
  const preview = await call("preview_import",false,args,request,handoffId);
  expect(preview.content).not.toContain("replacement");
  expect(JSON.parse(preview.content).expectedConflicts).toEqual(["A.md@1"]);
  const run = (approved:boolean, expectedConflicts:string[]) => call("import_notes",approved,
    { ...args, conflictMode:"skip", expectedConflicts },request,handoffId);
  expect((await run(false,[])).pause).toBeUndefined();
  const review = await run(false,["A.md@1"]);
  expect(review.pause.kind).toBe("action");
  expect(review.pause.payload.target).toContain("A.md（略過 V1）");
  expect(review.pause.payload.target).toContain("B.md（新增）");
  expect((await run(true,["A.md@1"])).stateChanged).toBe(true);
});

it("routes local controls and only opens manual transfers after approval", async () => {
  const toggleTheme = vi.fn(), settings = vi.fn(), sync = vi.fn();
  const release = bindAppActions({ theme: "light", toggleTheme, settings, sync });
  try {
    await call("set_theme", false, { theme: "light" });
    expect(toggleTheme).not.toHaveBeenCalled();
    await call("set_theme", false, { theme: "dark" });
    expect(toggleTheme).toHaveBeenCalledOnce();
    await call("open_settings", false, { tab: "indexes" });
    await call("open_settings", false, { tab: "sync", token: "invalid" });
    expect(settings.mock.calls).toEqual([["indexes"]]);
    await call("manual_sync", false, { mode: "upload" });
    expect(sync).not.toHaveBeenCalled();
    for (const mode of ["upload","download","sync"]) {
      expect((await call("manual_sync", true, { mode })).content).toContain("尚未連線");
    }
    expect(sync.mock.calls).toEqual([["upload"],["download"],["upload"]]);
  } finally { release(); }
  expect((await call("set_theme", false, { theme: "toggle" })).toolEvent.status).toBe("失敗");
});
