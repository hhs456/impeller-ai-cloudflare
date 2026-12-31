import {
  AlertTriangle, Bold, Check, Code2, Columns2, Eye, FileCode2, Globe, Heading, Hash, History, IndentDecrease, IndentIncrease,
  Italic, Link2, List, ListOrdered, ListTodo, Loader2, FolderInput, MoreHorizontal, PencilLine, Plus, Quote, Redo2,
  RefreshCw, Save, Sparkles, Strikethrough, Trash2, Undo2, Wand2
} from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent, RefObject } from "react";
import { Badge, Button, EmptyState, IconButton, Segmented } from "../../ui/primitives";
import { Menu, MenuItem, MenuSeparator } from "../../ui/overlay";
import { MarkdownBody } from "../../ui/markdown";
import { countWords, fileNameOf, relativeTime, wikiMarkdown } from "../../lib/utils";
import { clearQueuedNavigation, queueNavigation } from "../../lib/deferred-navigation";
import type { DeferredNavigation } from "../../lib/deferred-navigation";
import { applyEditorCommand, canIndentMarkdown } from "../../lib/editor-commands";
import type { EditorCommand, EditorSelection } from "../../lib/editor-commands";
import { keyboardWorkspaceHeight } from "../../lib/keyboard-viewport";
import { toSourceOffset, toTextareaOffset, wikiMarkdownWithSourceOffsets } from "../../lib/markdown-source";
import { parseNoteMarkdown } from "../../../shared/note-markdown";
import type { AppController } from "../../lib/useApp";
import { AliasHeader } from "./AliasControls";
import { NoteHistoryDialog } from "./NoteHistoryDialog";
import { NoteSaveFeedback } from "./NoteSaveFeedback";

const MODES = [
  { value: "edit" as const, label: <PencilLine size={14} strokeWidth={2} aria-hidden="true" />, title: "編輯原始碼" },
  { value: "split" as const, label: <Columns2 size={14} strokeWidth={2} aria-hidden="true" />, title: "編輯與預覽並排" },
  { value: "preview" as const, label: <Eye size={14} strokeWidth={2} aria-hidden="true" />, title: "預覽渲染結果" }
];

export function EditorPanel({ app, aliasManageRef, onManageAliases }: {
  app: AppController;
  aliasManageRef: RefObject<HTMLButtonElement | null>;
  onManageAliases: () => void;
}) {
  const note = app.selectedNote;
  const [historyId, setHistoryId] = useState<string | null>(null);
  const parsed = useMemo(() => parseNoteMarkdown(app.draft), [app.draft]);
  const tags = app.tagTargetsAvailable ? parsed.hashtags : parsed.tags;
  const noteTarget = app.tagTargetsAvailable && app.selectedTagTarget?.kind === "note"
    && app.selectedTagTarget.id === note?.id ? app.selectedTagTarget : null;
  const backlinks = app.currentBacklinks?.backlinks ?? [];
  const backlinkSummary = app.currentBacklinks?.error ? "反向連結不可用"
    : app.currentBacklinks ? `${backlinks.length} 個反向連結` : "載入反向連結中";
  const source = useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = useState<{ noteId: string; revision: number; start: number; end: number; direction?: EditorSelection["direction"] } | null>(null);
  const [editorSelection, setEditorSelection] = useState<EditorSelection>({ start: 0, end: 0, direction: "none" });
  const editorSelectionRef = useRef(editorSelection);
  const pendingLink = useRef<DeferredNavigation | null>(null);
  const [narrowViewport, setNarrowViewport] = useState(false);
  const [editorFocused, setEditorFocused] = useState(false);
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const keyboardBaseline = useRef(0);
  const keyboardBaselineWidth = useRef(0);
  useLayoutEffect(() => {
    const media = window.matchMedia("(max-width: 940px)");
    const update = () => setNarrowViewport(media.matches);
    keyboardBaseline.current = window.innerHeight;
    keyboardBaselineWidth.current = window.innerWidth;
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const workspace = source.current?.closest<HTMLElement>(".workspace");
    if (!narrowViewport || !viewport || !workspace || !editorFocused || document.activeElement !== source.current) {
      workspace?.classList.remove("keyboard-open");
      workspace?.style.removeProperty("--keyboard-workspace-height");
      setKeyboardVisible(false);
      return;
    }
    let frame = 0;
    const update = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (Math.abs(window.innerWidth - keyboardBaselineWidth.current) > 120) {
          keyboardBaseline.current = window.innerHeight;
          keyboardBaselineWidth.current = window.innerWidth;
        }
        const available = keyboardWorkspaceHeight({
          focused: document.activeElement === source.current,
          baselineHeight: keyboardBaseline.current,
          viewportHeight: viewport.height,
          offsetTop: viewport.offsetTop,
          scale: viewport.scale,
          workspaceTop: workspace.getBoundingClientRect().top
        });
        if (available === null) {
          workspace.classList.remove("keyboard-open");
          workspace.style.removeProperty("--keyboard-workspace-height");
          setKeyboardVisible(false);
          return;
        }
        workspace.style.setProperty("--keyboard-workspace-height", `${available}px`);
        workspace.classList.add("keyboard-open");
        setKeyboardVisible(true);
      });
    };
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    update();
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      if (frame) cancelAnimationFrame(frame);
      workspace.classList.remove("keyboard-open");
      workspace.style.removeProperty("--keyboard-workspace-height");
    };
  }, [app.editorMode, editorFocused, narrowViewport, note?.id]);
  useLayoutEffect(() => {
    if (narrowViewport && app.editorMode === "split") app.setEditorMode("edit");
  }, [app.editorMode, app.setEditorMode, narrowViewport]);
  useLayoutEffect(() => {
    const initial = { start: 0, end: 0, direction: "none" as const };
    editorSelectionRef.current = initial;
    setEditorSelection(initial);
  }, [note?.id]);
  useLayoutEffect(() => {
    if (!selection) return;
    if (selection.noteId !== note?.id || selection.revision !== app.draftRevision) {
      setSelection(null);
      return;
    }
    if (!source.current) return;
    source.current.focus({ preventScroll: true });
    source.current.setSelectionRange(selection.start, selection.end, selection.direction ?? "none");
    const restored = { start: selection.start, end: selection.end, direction: selection.direction };
    editorSelectionRef.current = restored;
    setEditorSelection(restored);
    app.setDraftSelection(restored);
    setSelection(null);
  }, [app.draftRevision, app.editorMode, app.setDraftSelection, note?.id, selection]);
  useLayoutEffect(() => () => {
    clearQueuedNavigation(pendingLink);
  }, [app.draftRevision, app.editorMode, narrowViewport, note?.id]);
  const previewSource = useMemo(() => note && !narrowViewport && app.editorMode === "preview"
    ? wikiMarkdownWithSourceOffsets(app.draft, parsed) : undefined,
  [app.draft, app.editorMode, narrowViewport, note?.id, parsed]);
  const renderedMarkdown = previewSource?.markdown ?? wikiMarkdown(app.draft, parsed);
  const words = countWords(app.draft);
  const modeOptions = narrowViewport ? MODES.filter(({ value }) => value !== "split") : MODES;

  const rememberSelection = (next: EditorSelection) => {
    editorSelectionRef.current = next;
    setEditorSelection(next);
  };
  const selectionFromTextarea = (textarea: HTMLTextAreaElement): EditorSelection => ({
    start: textarea.selectionStart,
    end: textarea.selectionEnd,
    direction: textarea.selectionDirection
  });
  const runCommand = (command: EditorCommand) => {
    if (!note) return;
    const current = editorSelectionRef.current;
    const sourceStart = toSourceOffset(app.draft, current.start);
    const sourceEnd = toSourceOffset(app.draft, current.end);
    const result = applyEditorCommand(app.draft, { start: sourceStart, end: sourceEnd, direction: current.direction }, command);
    if (result.value === app.draft) return;
    const nextSelection: EditorSelection = {
      start: toTextareaOffset(result.value, result.selection.start),
      end: toTextareaOffset(result.value, result.selection.end),
      direction: result.selection.direction
    };
    rememberSelection(nextSelection);
    app.setDraft(result.value, { kind: "command", selection: nextSelection });
    setSelection({ noteId: note.id, revision: app.draftRevision + 1, ...nextSelection });
  };
  const restoreHistory = (entry: ReturnType<typeof app.undoDraft>) => {
    if (!entry || !note) return;
    const nextSelection = entry.selection ?? { start: 0, end: 0, direction: "none" as const };
    rememberSelection(nextSelection);
    setSelection({ noteId: note.id, revision: app.draftRevision + 1, ...nextSelection });
  };
  const keepTextareaFocus = (event: MouseEvent<HTMLButtonElement>) => event.preventDefault();
  const rawSelection = {
    start: toSourceOffset(app.draft, editorSelection.start),
    end: toSourceOffset(app.draft, editorSelection.end)
  };
  const indentEnabled = canIndentMarkdown(app.draft, rawSelection.start, rawSelection.end);

  const handleEditorKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const modifier = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (modifier && key === "z") {
      event.preventDefault();
      restoreHistory(event.shiftKey ? app.redoDraft() : app.undoDraft());
      return;
    }
    if (modifier && key === "y") {
      event.preventDefault();
      restoreHistory(app.redoDraft());
      return;
    }
    const command = modifier && key === "b" ? "bold" : modifier && key === "i" ? "italic" : null;
    if (command) {
      event.preventDefault();
      runCommand(command);
      return;
    }
    if (event.key === "Tab" && indentEnabled) {
      event.preventDefault();
      runCommand(event.shiftKey ? "outdent" : "indent");
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      app.setEditorMode("preview");
    }
  };

  const deferLinkClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!previewSource || app.editorMode !== "preview" || narrowViewport || event.defaultPrevented
      || event.button !== 0 || event.detail === 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if ((event.nativeEvent as PointerEvent).pointerType === "touch") return;
    const target = event.target instanceof Element ? event.target : null;
    const anchor = target?.closest<HTMLAnchorElement>("a");
    if (!anchor || !event.currentTarget.contains(anchor) || !anchor.querySelector(".md-source-leaf")) return;
    const wikiTarget = anchor.dataset.wikiTarget;
    const href = anchor.href;
    if (wikiTarget === undefined && (!anchor.getAttribute("href")?.trim() || !href)) return;
    const targetKey = wikiTarget === undefined ? href : `wiki:${wikiTarget}`;
    const noteId = note?.id;
    if (!noteId) return;
    const revision = app.draftRevision;
    const navigate = () => {
      if (app.selectedNote?.id !== noteId || app.draftRevision !== revision || app.editorMode !== "preview") return;
      if (wikiTarget !== undefined) void app.openWikiTarget(wikiTarget);
      else window.open(href, "_blank", "noopener,noreferrer");
    };
    queueNavigation(pendingLink, targetKey, event.detail, navigate);
    event.preventDefault();
    event.stopPropagation();
  };

  const locateSource = (event: MouseEvent<HTMLDivElement>) => {
    if (!previewSource || !note || app.editorMode !== "preview" || narrowViewport) return;
    if ((event.nativeEvent as PointerEvent).pointerType === "touch") return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest("button, input, img, .code-bar")) return;
    const leaf = target.closest<HTMLElement>(".md-source-leaf");
    if (!leaf || !event.currentTarget.contains(leaf)) return;
    const owner = event.currentTarget.ownerDocument as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    const point = owner.caretPositionFromPoint?.(event.clientX, event.clientY);
    const range = point ? null : owner.caretRangeFromPoint?.(event.clientX, event.clientY);
    const textNode = point?.offsetNode ?? range?.startContainer;
    const textOffset = point?.offset ?? range?.startOffset;
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE || textOffset === undefined || !leaf.contains(textNode)) return;
    const text = textNode.textContent ?? "";
    const touched = text[textOffset] ?? text[textOffset - 1];
    if (!touched || /\s/u.test(touched)) return;

    let originalOffset: number | null = null;
    const serialized = leaf.dataset.sourceOffsets;
    if (serialized) {
      try {
        const offsets = JSON.parse(serialized) as number[];
        const offset = offsets[textOffset];
        if (Number.isInteger(offset) && offset >= 0) originalOffset = offset;
      } catch { /* Use the block range when marker data is malformed. */ }
    } else if (leaf.dataset.sourceStart !== undefined) {
      const start = Number(leaf.dataset.sourceStart);
      if (Number.isInteger(start)) originalOffset = start + textOffset;
    }
    let start: number;
    let end: number;
    if (originalOffset !== null) {
      start = end = toTextareaOffset(app.draft, originalOffset);
    } else {
      const blockStart = Number(leaf.dataset.sourceBlockStart);
      const blockEnd = Number(leaf.dataset.sourceBlockEnd);
      if (!Number.isInteger(blockStart) || !Number.isInteger(blockEnd) || blockEnd <= blockStart) return;
      start = toTextareaOffset(app.draft, blockStart);
      end = toTextareaOffset(app.draft, blockEnd);
    }
    if (start < 0 || end < start || end > app.draft.length) return;
    event.preventDefault();
    setSelection({ noteId: note.id, revision: app.draftRevision, start, end });
    app.setEditorMode("edit");
  };

  const status = app.saveState === "conflict"
    ? { tone: "danger" as const, icon: <AlertTriangle size={13} strokeWidth={2.1} aria-hidden="true" />, text: "版本衝突" }
    : app.saveState === "blocked" || app.saveState === "error"
      ? { tone: "danger" as const, icon: <AlertTriangle size={13} strokeWidth={2.1} aria-hidden="true" />, text: app.saveState === "blocked" ? "儲存受阻" : "儲存失敗" }
      : app.saveState === "saving"
        ? { tone: "warning" as const, icon: <Loader2 size={13} strokeWidth={2.1} className="spin" aria-hidden="true" />, text: "儲存中" }
        : app.dirty
          ? { tone: "warning" as const, icon: <PencilLine size={13} strokeWidth={2.1} aria-hidden="true" />, text: "未儲存草稿" }
          : { tone: "success" as const, icon: <Check size={13} strokeWidth={2.4} aria-hidden="true" />, text: import.meta.env.MODE === "native" ? "已儲存於本機" : "已同步" };

  return (
    <div className={`panel editor-panel ${note ? "note-editor-panel" : ""} ${keyboardVisible ? "keyboard-open" : ""}`}>
      <div className="editor-head">
        <div className="editor-identity">
          <div className="breadcrumbs">
            <span>{app.selectedWorkspace?.name ?? "工作區"}</span>
            <i aria-hidden="true">/</i>
            <strong title={note?.path}>{note ? fileNameOf(note.path) : "未選擇筆記"}</strong>
            {note && <small title={note.path}>{note.path}</small>}
          </div>
          {note && <AliasHeader key={note.id} app={app} manageRef={aliasManageRef} onManage={onManageAliases} />}
        </div>
        <div className="editor-tools">
          {note && <Badge tone={status.tone} className="save-pill">{status.icon}{status.text}</Badge>}
          <Segmented ariaLabel="編輯器檢視模式" value={app.editorMode} options={modeOptions} onChange={app.setEditorMode} size="sm" />
          {app.dirty && (
            <Button size="sm" variant="primary" icon={<Save />} disabled={app.saveState === "saving" || app.saveState === "conflict"} onClick={() => void app.saveNote()}>儲存</Button>
          )}
          {note && app.editorMode !== "preview" && <Button size="sm" variant="secondary" icon={<Eye />}
            disabled={app.saveState === "saving" || app.saveState === "conflict"}
            onClick={() => void app.saveAndView()}>儲存並檢視</Button>}
          {note && (
            <Menu ariaLabel="筆記操作" icon={<MoreHorizontal size={16} strokeWidth={2} aria-hidden="true" />} width={210}>
              {(close) => <>
                {import.meta.env.MODE === "native" && <MenuItem icon={<History size={15} aria-hidden="true" />}
                  onClick={() => { close(); setHistoryId(note.id); }}>修改歷程</MenuItem>}
                <MenuItem icon={<PencilLine size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.renameOrMoveNote(); }}>重新命名</MenuItem>
                <MenuItem icon={<FolderInput size={15}/>} onClick={() => { close(); void app.renameOrMoveNote(true); }}>移動路徑</MenuItem>
                <MenuItem icon={<FolderInput size={15} strokeWidth={1.9} aria-hidden="true" />} disabled={app.chatLoading || app.saveState === "conflict"}
                  onClick={() => { close(); void app.openManualMove("note", note.id); }}>移至其他工作區</MenuItem>
                <MenuItem icon={<Save size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.saveDraftAsCopy(); }}>另存草稿副本</MenuItem>
                <MenuSeparator />
                <MenuItem tone="danger" icon={<Trash2 size={15} strokeWidth={1.9} aria-hidden="true" />} onClick={() => { close(); void app.deleteNote(); }}>刪除筆記</MenuItem>
              </>}
            </Menu>
          )}
        </div>
      </div>

      {note && historyId === note.id && <NoteHistoryDialog key={note.id} version={app.version} blocked={app.dirty || app.saveState === "saving" || app.saveState === "conflict"} mutateSavedNotes={app.mutateSavedNotes} noteId={note.id} path={note.path} onClose={() => setHistoryId(null)} />}
      <NoteSaveFeedback app={app} />

      {note && app.editorMode !== "preview" && <div className="format-toolbar" role="toolbar" aria-label="Markdown 格式工具">
        <span className="format-tool-group" role="group" aria-label="文字格式">
          <IconButton type="button" size="sm" label="粗體（Ctrl/Cmd+B）" icon={<Bold />} onMouseDown={keepTextareaFocus} onClick={() => runCommand("bold")} />
          <IconButton type="button" size="sm" label="斜體（Ctrl/Cmd+I）" icon={<Italic />} onMouseDown={keepTextareaFocus} onClick={() => runCommand("italic")} />
          <IconButton type="button" size="sm" label="刪除線" icon={<Strikethrough />} onMouseDown={keepTextareaFocus} onClick={() => runCommand("strike")} />
          <IconButton type="button" size="sm" label="插入連結" icon={<Link2 />} onMouseDown={keepTextareaFocus} onClick={() => runCommand("link")} />
          <IconButton type="button" size="sm" label="行內程式碼" icon={<Code2 />} onMouseDown={keepTextareaFocus} onClick={() => runCommand("inlineCode")} />
        </span>
        <span className="format-tool-group" role="group" aria-label="區塊格式">
          <IconButton type="button" size="sm" label="標題 2" icon={<Heading />} onMouseDown={keepTextareaFocus} onClick={() => runCommand("heading")} />
          <IconButton type="button" size="sm" label="項目清單" icon={<List />} onMouseDown={keepTextareaFocus} onClick={() => runCommand("bulletList")} />
          <IconButton type="button" size="sm" label="編號清單" icon={<ListOrdered />} onMouseDown={keepTextareaFocus} onClick={() => runCommand("numberedList")} />
          <IconButton type="button" size="sm" label="任務清單" icon={<ListTodo />} onMouseDown={keepTextareaFocus} onClick={() => runCommand("taskList")} />
          <IconButton type="button" size="sm" label="引用區塊" icon={<Quote />} onMouseDown={keepTextareaFocus} onClick={() => runCommand("quote")} />
          <IconButton type="button" size="sm" label="程式碼區塊" icon={<Code2 />} onMouseDown={keepTextareaFocus} onClick={() => runCommand("codeBlock")} />
        </span>
        <span className="format-tool-group" role="group" aria-label="編輯歷史與縮排">
          <IconButton type="button" size="sm" label="復原（Ctrl/Cmd+Z）" icon={<Undo2 />} disabled={!app.canUndoDraft}
            onMouseDown={keepTextareaFocus} onClick={() => restoreHistory(app.undoDraft())} />
          <IconButton type="button" size="sm" label="重做（Ctrl/Cmd+Shift+Z）" icon={<Redo2 />} disabled={!app.canRedoDraft}
            onMouseDown={keepTextareaFocus} onClick={() => restoreHistory(app.redoDraft())} />
          <IconButton type="button" size="sm" label="減少縮排（Shift+Tab）" icon={<IndentDecrease />} disabled={!indentEnabled}
            onMouseDown={keepTextareaFocus} onClick={() => runCommand("outdent")} />
          <IconButton type="button" size="sm" label="增加縮排（Tab）" icon={<IndentIncrease />} disabled={!indentEnabled}
            onMouseDown={keepTextareaFocus} onClick={() => runCommand("indent")} />
        </span>
      </div>}

      {!note ? (
        <EmptyState
          icon={<FileCode2 />}
          title="從一頁開始"
          description={<>在左側選擇筆記、建立新頁，或匯入 Markdown ZIP。<br />AI 提案與反向連結都會在同一個工作區裡運作。</>}
          action={<Button variant="primary" icon={<PencilLine />} onClick={() => void app.createNote()}>建立筆記</Button>}
        />
      ) : (
        <>
          {parsed.metadataError && (
            <div className="note-link-warning" role="status">無法讀取檔首 YAML。原文仍保留，但不會使用這段的別名。</div>
          )}
          <div className={`editor-body mode-${app.editorMode}`}>
            {app.editorMode !== "preview" && (
              <textarea
                ref={source}
                className="md-source"
                data-view-scroll="editor-source"
                aria-label="Markdown 原始碼"
                value={app.draft}
                spellCheck={false}
                onFocus={() => {
                  keyboardBaseline.current = window.innerHeight;
                  keyboardBaselineWidth.current = window.innerWidth;
                  setEditorFocused(true);
                }}
                onBlur={() => { setEditorFocused(false); setKeyboardVisible(false); }}
                onChange={(event) => {
                  const nextSelection = selectionFromTextarea(event.currentTarget);
                  rememberSelection(nextSelection);
                  app.setDraft(event.currentTarget.value, { kind: "input", selection: nextSelection });
                }}
                onSelect={(event) => {
                  const nextSelection = selectionFromTextarea(event.currentTarget);
                  rememberSelection(nextSelection);
                  app.setDraftSelection(nextSelection);
                }}
                onCompositionStart={() => app.beginDraftComposition(editorSelectionRef.current)}
                onCompositionEnd={(event) => {
                  const nextSelection = selectionFromTextarea(event.currentTarget);
                  rememberSelection(nextSelection);
                  app.endDraftComposition(event.currentTarget.value, nextSelection);
                }}
                onKeyDown={handleEditorKeyDown}
              />
            )}
            {app.editorMode !== "edit" && (
              <div className="md-render" data-view-scroll="editor-preview" onClickCapture={deferLinkClick} onDoubleClick={locateSource}>
                <MarkdownBody source={renderedMarkdown} sourceOffsets={previewSource}
                  onWikiLink={(target) => void app.openWikiTarget(target)} />
              </div>
            )}
          </div>

          <div className="editor-links">
            <details key={note.id} open>
              <summary>
                <Link2 size={14} strokeWidth={2} aria-hidden="true" />
                <b>連結與標籤</b>
                <small>{backlinkSummary} · {tags.length} 個標籤</small>
              </summary>
              <div className="links-body">
                {backlinks.length > 0 ? (
                  <div className="link-group">
                    <span className="link-head">其他頁面引用這裡</span>
                    <div className="link-items">
                      {backlinks.map((backlink) => (
                        <button
                          key={backlink.id}
                          type="button"
                          className="link-row"
                          onClick={() => {
                            const target = app.notes.find((item) => item.id === backlink.id);
                            if (target) void app.selectNote(target);
                          }}
                        >
                          <b>{backlink.title}</b>
                          <small>{backlink.path}</small>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : <span className="link-none" role="status">{app.currentBacklinks?.error
                  ? `無法載入反向連結：${app.currentBacklinks.error}`
                  : app.currentBacklinks ? "還沒有其他頁面連結到這裡。" : "正在載入反向連結…"}</span>}
                <div className="link-group">
                  <span className="link-head">本頁標籤</span>
                  <div className="tag-row tag-row-scroll">
                    {tags.map((tag) => (
                      <span className="tag-actions" key={tag.key}>
                        <button type="button" className="tag-chip" onClick={() => {
                          app.setTagTab("notes"); app.setQuery(`#${tag.label}`); app.setMobilePanel("files");
                        }}>#{tag.label}</button>
                        <IconButton size="sm" variant="ghost" label={`修改或移除 #${tag.label}（定位原文）`} icon={<PencilLine />} onClick={() => {
                          if (app.editorMode === "preview") app.setEditorMode("edit");
                          setSelection({ noteId: note.id, revision: app.draftRevision,
                            start: toTextareaOffset(app.draft, tag.start), end: toTextareaOffset(app.draft, tag.end) });
                        }} />
                      </span>
                    ))}
                    <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => void app.addNoteTag()}>新增標籤</Button>
                  </div>
                </div>
              </div>
            </details>
            {noteTarget && <details open>
              <summary><Hash size={14} strokeWidth={2} aria-hidden="true" /><b>作為標籤的使用筆記</b>
                <small>{noteTarget.use_count} 篇保存筆記</small></summary>
              <div className="links-body">
                <div className="link-group">
                  <span className="link-head">引用這篇筆記的 hashtag</span>
                  {app.selectedTagTargetNotes.length ? <div className="link-items">
                    {app.selectedTagTargetNotes.map((sourceNote) => <button key={sourceNote.id} type="button" className="link-row"
                      onClick={() => void app.openTagNote(sourceNote.id)}>
                      <b>{sourceNote.title}</b><small>{sourceNote.path} · {sourceNote.matched_labels} · {sourceNote.occurrences} 次</small>
                    </button>)}
                    {app.tagTargetNotesHasMore && <Button size="sm" variant="ghost" disabled={app.tagTargetNotesLoading}
                      onClick={() => void app.loadMoreTagTargetNotes()}>{app.tagTargetNotesLoading ? "載入中…" : "載入更多筆記"}</Button>}
                  </div> : <span className="link-none" role="status">
                    {app.tagTargetNotesStatus === "failed" ? "使用筆記載入失敗，稍後重試。"
                      : app.tagTargetNotesStatus === "pending" ? "正在載入使用筆記…"
                        : noteTarget.use_count === 0 ? "目前沒有保存筆記引用這裡。" : "索引中沒有可顯示的使用筆記。"}
                  </span>}
                </div>
              </div>
            </details>}
          </div>

          <div className="editor-foot">
            <span className="foot-meta">
              <b>{words.toLocaleString("zh-TW")}</b> 字 · <b>{app.draft.length.toLocaleString("zh-TW")}</b> 字元 ·
              V{note.version} · 更新 {relativeTime(note.updated_at) || "剛剛"}
            </span>
            <span className="foot-meta">
              <Badge tone={note.embedding_status === "ready" ? "success" : note.embedding_status === "pending" ? "warning" : "danger"} dot>
                {note.embedding_status === "ready" ? "已索引" : note.embedding_status === "pending"
                  ? (import.meta.env.MODE === "native" ? "尚未建立語意索引" : "索引重建中") : "索引失敗"}
              </Badge>
              <Button size="sm" variant="ghost" className="index-status-refresh" type="button"
                icon={<RefreshCw className={app.indexStatusRefreshing ? "spin" : undefined} />}
                loading={app.indexStatusRefreshing} disabled={app.indexStatusRefreshing}
                title={import.meta.env.MODE === "native" ? "儲存後只建立目前筆記的語意索引，可能產生費用" : "重新查詢伺服器上的索引狀態，不會重新執行索引"}
                onClick={() => void app.refreshNoteIndexStatus(import.meta.env.MODE === "native" ? app.saveNote : undefined)}>
                {import.meta.env.MODE === "native" ? app.indexStatusRefreshing ? "處理中…" : "語意索引" : "更新狀態"}
              </Button>
            </span>
            <label className="proposal-web-toggle" title={!(app.bootstrap?.settings.credentials.tavily.available || app.bootstrap?.settings.credentials.tavily.configured) ? "請先設定搜尋連線" : "只影響下一次手動提案，不會改動對話設定"}>
              <input type="checkbox" checked={app.proposalWebEnabled} disabled={!(app.bootstrap?.settings.credentials.tavily.available || app.bootstrap?.settings.credentials.tavily.configured)}
                onChange={(event) => app.setProposalWebEnabled(event.target.checked)} />
              <Globe size={12} aria-hidden="true" />提案搜尋網路
            </label>
            <Button
              size="sm"
              variant="accent"
              icon={app.proposalBusy ? undefined : <Wand2 />}
              loading={app.proposalBusy}
              disabled={app.dirty || app.saveState !== "saved" || !app.openrouterReady}
              title={!app.openrouterReady ? "請先在「設定」完成 OpenRouter 憑證" : app.dirty ? "請先儲存筆記" : undefined}
              onClick={() => void app.requestNoteProposal()}
            >
              {app.proposalBusy ? "提案產生中" : !app.openrouterReady ? "需設定 OpenRouter" : <><Sparkles size={13} strokeWidth={2.1} aria-hidden="true" />AI 修改提案</>}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
