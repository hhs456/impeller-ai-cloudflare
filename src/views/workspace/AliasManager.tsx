import { ArrowDown, ArrowLeft, ArrowUp, PencilLine, Save, Search, Trash2 } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { readNoteAliasDraft, validateNoteAlias } from "../../../shared/note-markdown";
import type { Note } from "../../lib/types";
import type { AppController } from "../../lib/useApp";
import { Badge, Button, IconButton } from "../../ui/primitives";
import { AliasAddForm, aliasEditNotice, aliasIssueLabel, applyAliasEdit, duplicateAlias } from "./AliasControls";
import { NoteSaveFeedback } from "./NoteSaveFeedback";

export function AliasManager({ app, note, onBack }: { app: AppController; note: Note; onBack: () => void }) {
  const { status, rows, reason } = readNoteAliasDraft(app.draft);
  const canEdit = status !== "unsafe";
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [rename, setRename] = useState<{ index: number; value: string; original: string }>();
  const [error, setError] = useState<string>();
  const title = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const addInput = useRef<HTMLInputElement>(null);
  const renameInput = useRef<HTMLInputElement>(null);
  const focus = useRef<{ index: number; action: string } | null>(null);
  const knownAliases = useRef<string[]>([]);
  const renameId = useId();

  useLayoutEffect(() => { title.current?.focus(); }, []);
  useLayoutEffect(() => {
    const values = rows.map(({ value }) => value);
    if (knownAliases.current.some((value, index) => value !== values[index])) {
      // A reload can replace the list while this page is open. Never reuse its old row indices.
      setSelected(new Set());
      setRename(undefined);
      setError(undefined);
    }
    knownAliases.current = values;
  }, [rows]);
  useLayoutEffect(() => {
    if (rename?.index === undefined) return;
    renameInput.current?.focus();
    renameInput.current?.select();
  }, [rename?.index]);
  useLayoutEffect(() => {
    if (!focus.current) return;
    const { index, action } = focus.current;
    focus.current = null;
    const row = list.current?.querySelector(`[data-alias-row="${index}"]`);
    const button = row?.querySelector<HTMLElement>(`[data-alias-action="${action}"]:not(:disabled)`);
    (button ?? row?.querySelector("input[type=checkbox]") ?? addInput.current ?? title.current)?.focus();
  });

  function edit(change: (values: string[]) => string | void) {
    let updated: string[] | undefined;
    const issue = applyAliasEdit(app, (values) => {
      if (values.length !== rows.length || values.some((value, index) => value !== rows[index].value)) {
        return "別名清單已更新，請重新選擇後再試。";
      }
      const result = change(values);
      if (!result) updated = values;
      return result;
    });
    if (!issue && updated) knownAliases.current = updated;
    setError(issue || undefined);
    return !issue;
  }

  function remove(indices: Set<number>) {
    if (!edit((values) => {
      for (let index = values.length - 1; index >= 0; index--) {
        if (indices.has(index)) values.splice(index, 1);
      }
    })) return;
    const first = [...indices].reduce((min, index) => Math.min(min, index), rows.length);
    focus.current = { index: Math.min(first, rows.length - indices.size - 1), action: "remove" };
    setSelected((current) => {
      const remaining = new Set<number>();
      let offset = 0;
      rows.forEach((_, index) => {
        if (indices.has(index)) offset++;
        else if (current.has(index)) remaining.add(index - offset);
      });
      return remaining;
    });
  }

  function move(index: number, next: number) {
    if (!edit((values) => { [values[index], values[next]] = [values[next], values[index]]; })) return;
    focus.current = { index: next, action: next < index ? "up" : "down" };
    setSelected((current) => {
      const moved = new Set(current);
      moved.delete(index);
      moved.delete(next);
      if (current.has(index)) moved.add(next);
      if (current.has(next)) moved.add(index);
      return moved;
    });
  }

  function endRename(index: number) {
    setError(undefined);
    focus.current = { index, action: "rename" };
    setRename(undefined);
  }

  const selectedCount = rows.filter((_, index) => selected.has(index)).length;

  return (
    <section className="panel alias-manager" aria-labelledby="alias-manager-title">
      <header className="alias-manager-head">
        <Button type="button" variant="ghost" icon={<ArrowLeft />} onClick={onBack}>返回編輯器</Button>
        <div className="alias-title">
          <h2 ref={title} id="alias-manager-title" tabIndex={-1}>編輯別名</h2>
          <p>{note.path}</p>
        </div>
        <div className="alias-save-actions">
          <span role="status">
            <Badge tone={app.dirty || app.saveState === "saving" ? "warning" : "success"}>
              {app.saveState === "saving" ? "儲存中" : app.dirty ? "未儲存" : import.meta.env.MODE === "native" ? "已儲存於本機" : "已同步"}
            </Badge>
          </span>
          <Button type="button" size="sm" icon={<Search />} loading={app.wikiImpact?.status === "checking" && app.saveState !== "saving"}
            disabled={!app.dirty || app.saveState === "saving"} onClick={() => void app.checkWikiImpact()}>檢查影響</Button>
          <Button type="button" size="sm" variant="primary" icon={<Save />} disabled={!app.dirty || app.saveState === "saving"}
            onClick={() => void app.saveNote()}>儲存</Button>
        </div>
      </header>

      <div className="alias-manager-body">
        <p className="alias-hint">同一工作區可用 <code>[[別名]]</code> 連到這篇筆記。別名和正文一起儲存。</p>
        <NoteSaveFeedback app={app} />
        {!canEdit ? <p className="alias-error" role="alert">{aliasEditNotice(reason)}</p> : <>
          <AliasAddForm app={app} inputRef={addInput} />
          <section aria-label="別名清單" className="alias-list-section">
            <div className="alias-list-tools">
              <strong>{rows.length} 個別名</strong>
              <span className="alias-hint" role="status">已選取 {selectedCount} 個</span>
              <Button type="button" size="sm" variant="ghost" disabled={!rows.length || selectedCount === rows.length}
                onClick={() => setSelected(new Set(rows.map((_, index) => index)))}>全選</Button>
              <Button type="button" size="sm" variant="ghost" disabled={!selectedCount}
                onClick={() => setSelected(new Set())}>清除選取</Button>
              <Button type="button" size="sm" variant="danger" disabled={!selectedCount || Boolean(rename)}
                icon={<Trash2 />} onClick={() => remove(new Set([...selected].filter((index) => index < rows.length)))}>移除選取</Button>
            </div>
            {rows.length === 0 && <p className="alias-hint">尚未設定別名。</p>}
            {error && !rename && <p className="alias-error" role="alert">{error}</p>}
            <ol ref={list} className="alias-list">
              {rows.map(({ value, issue }, index) => {
                const name = value.trim() ? value : "空白別名";
                return (
                  <li key={index} data-alias-row={index} className="alias-row">
                    <label className="alias-select">
                      <input type="checkbox" aria-label={`選取第 ${index + 1} 個別名：${name}`} checked={selected.has(index)}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setSelected((current) => {
                            const next = new Set(current);
                            if (checked) next.add(index); else next.delete(index);
                            return next;
                          });
                        }} />
                    </label>
                    {rename?.index === index ? (
                      <form className="alias-form" onKeyDown={(event) => {
                        if (event.key === "Escape") { event.stopPropagation(); endRename(index); }
                      }} onSubmit={(event) => {
                        event.preventDefault();
                        const alias = validateNoteAlias(rename.value);
                        if (alias.issue) { setError(aliasIssueLabel[alias.issue]); renameInput.current?.focus(); return; }
                        if (edit((values) => {
                          if (values[index] !== rename.original) return "這個別名已變更，請取消改名後重試。";
                          if (duplicateAlias(values, alias.key, index)) return aliasIssueLabel.duplicate;
                          values[index] = alias.value;
                        })) endRename(index);
                        else renameInput.current?.focus();
                      }}>
                        <label className="alias-field" htmlFor={renameId}>
                          <span>修改別名</span>
                          <input id={renameId} ref={renameInput} value={rename.value} aria-invalid={Boolean(error)}
                            aria-describedby={error ? `${renameId}-error` : undefined}
                            onChange={(event) => { setRename({ ...rename, value: event.target.value }); setError(undefined); }} />
                        </label>
                        <Button type="submit">套用</Button>
                        <Button type="button" variant="ghost" onClick={() => endRename(index)}>取消</Button>
                        {error && <p id={`${renameId}-error`} className="alias-error" role="alert">{error}</p>}
                      </form>
                    ) : <>
                      <div className="alias-row-value">
                        <span>{name}</span>
                        {issue && <small className="alias-error">{aliasIssueLabel[issue]}</small>}
                      </div>
                      <div className="alias-row-actions">
                        <IconButton type="button" data-alias-action="rename" label={`改名：${name}`} icon={<PencilLine />}
                          disabled={Boolean(rename)} onClick={() => { setError(undefined); setRename({ index, value, original: value }); }} />
                        <IconButton type="button" data-alias-action="up" label={`上移：${name}`} icon={<ArrowUp />}
                          disabled={index === 0 || Boolean(rename)} onClick={() => move(index, index - 1)} />
                        <IconButton type="button" data-alias-action="down" label={`下移：${name}`} icon={<ArrowDown />}
                          disabled={index === rows.length - 1 || Boolean(rename)} onClick={() => move(index, index + 1)} />
                        <IconButton type="button" data-alias-action="remove" label={`移除別名：${name}`} icon={<Trash2 />}
                          disabled={Boolean(rename)} onClick={() => remove(new Set([index]))} />
                      </div>
                    </>}
                  </li>
                );
              })}
            </ol>
          </section>
        </>}
      </div>
    </section>
  );
}
