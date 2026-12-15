import { Plus, Tag, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, RefObject } from "react";
import { readNoteAliasDraft, validateNoteAlias, writeNoteAliasDraft } from "../../../shared/note-markdown";
import type { AppController } from "../../lib/useApp";
import { Button } from "../../ui/primitives";

export const aliasIssueLabel = {
  empty: "別名不能空白。",
  invalid: "此名稱不能作為 Wiki 別名。",
  path: "別名不能是路徑，請改用不含路徑的名稱。",
  duplicate: "此名稱與另一個別名重複（不區分大小寫及 Unicode 等價拼法）。"
};

export function aliasEditNotice(reason: ReturnType<typeof readNoteAliasDraft>["reason"]) {
  return reason === "invalid-yaml"
    ? "檔首 YAML 有錯誤或未閉合。請先在編輯器的原始碼模式修正，原文不會被覆寫。"
    : "無法安全修改檔首的 aliases。請在原始碼模式檢查，將 aliases 改為字串清單並保留其他欄位。";
}

export function applyAliasEdit(app: AppController, edit: (values: string[]) => string | void) {
  const body = app.getDraft();
  const current = readNoteAliasDraft(body);
  if (current.status === "unsafe") return aliasEditNotice(current.reason);
  const values = current.rows.map(({ value }) => value);
  const error = edit(values);
  if (error) return error;
  const result = writeNoteAliasDraft(body, values);
  if (!result.ok) return result.reason === "invalid-aliases"
    ? "無法套用這個別名變更，請檢查名稱後再試。" : aliasEditNotice(result.reason);
  if (result.body !== body) app.setDraft(result.body, { kind: "command" });
}

export function duplicateAlias(values: string[], key: string | null, except = -1) {
  return values.some((value, index) => index !== except && validateNoteAlias(value).key === key);
}

export function AliasAddForm({ app, inputRef, onAdded, onCancel }: {
  app: AppController;
  inputRef: RefObject<HTMLInputElement | null>;
  onAdded?: () => void;
  onCancel?: () => void;
}) {
  const id = useId();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string>();

  function submit(event: FormEvent) {
    event.preventDefault();
    const alias = validateNoteAlias(value);
    const issue = alias.issue ? aliasIssueLabel[alias.issue] : applyAliasEdit(app, (values) => {
      if (duplicateAlias(values, alias.key)) return aliasIssueLabel.duplicate;
      values.push(alias.value);
    });
    setError(issue || undefined);
    if (issue) {
      inputRef.current?.focus();
    } else {
      setValue("");
      if (onAdded) onAdded();
      else inputRef.current?.focus();
    }
  }

  return (
    <form className="alias-form" onSubmit={submit} onKeyDown={(event) => {
      if (event.key === "Escape" && onCancel) { event.stopPropagation(); onCancel(); }
    }}>
      <label className="alias-field" htmlFor={id}>
        <span>新增別名</span>
        <input ref={inputRef} id={id} value={value} onChange={(event) => { setValue(event.target.value); setError(undefined); }}
          aria-invalid={Boolean(error)} aria-describedby={error ? `${id}-error` : undefined} />
      </label>
      <Button type="submit" icon={<Plus />}>新增</Button>
      {onCancel && <Button type="button" variant="ghost" onClick={onCancel}>取消</Button>}
      {error && <p id={`${id}-error`} className="alias-error" role="alert">{error}</p>}
    </form>
  );
}

export function AliasHeader({ app, manageRef, onManage }: {
  app: AppController;
  manageRef: RefObject<HTMLButtonElement | null>;
  onManage: () => void;
}) {
  const { rows, status, reason } = readNoteAliasDraft(app.draft);
  const chips = rows.filter((row) => !row.issue);
  const chipLabels = JSON.stringify(chips.map(({ value }) => value));
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string>();
  const [layout, setLayout] = useState({ visible: 0, showCount: false });
  const { visible, showCount } = layout;
  const strip = useRef<HTMLDivElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const restoreIndex = useRef<number | null>(null);
  const counter = useRef<HTMLSpanElement>(null);
  const canEdit = status !== "unsafe";

  useLayoutEffect(() => {
    const row = strip.current;
    if (!row) return;
    const elements = Array.from(row.querySelectorAll<HTMLElement>(".alias-chip"));
    const measure = () => {
      const gap = Number.parseFloat(getComputedStyle(row).columnGap);
      const cap = row.getBoundingClientRect().width;
      const widths = elements.map((element) => element.getBoundingClientRect().width);
      const countWidth = counter.current?.getBoundingClientRect().width ?? 0;
      let used = 0;
      let fit = 0;
      for (const width of widths) {
        const next = used + (fit ? gap : 0) + width;
        if (next > cap) break;
        used = next;
        fit++;
      }
      if (fit > 1 && fit < chips.length && used + gap + countWidth > cap) {
        used -= widths[--fit]! + gap;
      }
      const focused = elements.findIndex((element) => element.contains(document.activeElement));
      if (focused >= fit) {
        const button = elements[fit - 1]?.querySelector("button");
        const fallback = button?.getClientRects().length ? button
          : add.current?.getClientRects().length ? add.current : manageRef.current;
        fallback?.focus();
      }
      const showCount = chips.length > fit && used + (fit ? gap : 0) + countWidth <= cap && cap > 0;
      setLayout((current) => current.visible === fit && current.showCount === showCount ? current : { visible: fit, showCount });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    elements.forEach((element) => observer.observe(element));
    if (counter.current) observer.observe(counter.current);
    return () => observer.disconnect();
  }, [chipLabels, chips.length, manageRef]);

  useLayoutEffect(() => {
    if (adding && canEdit) input.current?.focus();
  }, [adding, canEdit]);

  useLayoutEffect(() => {
    if (restoreIndex.current === null) return;
    const index = restoreIndex.current;
    const frame = requestAnimationFrame(() => {
      restoreIndex.current = null;
      const buttons = strip.current?.querySelectorAll<HTMLButtonElement>(".alias-chip:not(.is-hidden) button");
      (buttons?.[Math.min(buttons.length - 1, index)] ?? (canEdit ? add.current : manageRef.current))?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [app.draft, visible, canEdit, manageRef]);

  function remove(value: string, index: number) {
    const result = applyAliasEdit(app, (values) => {
      const current = values.indexOf(value);
      if (current < 0) return "別名已變更，請重新選擇。";
      values.splice(current, 1);
    });
    setError(result || undefined);
    if (!result) restoreIndex.current = index;
  }

  function closeAdd() {
    setAdding(false);
    add.current?.focus();
  }

  return <>
    <div className="alias-head">
      <div ref={strip} className="alias-strip" role="group" aria-label="筆記別名">
        {chips.map(({ key, value }, index) => (
          <span key={key} className={`alias-chip${index >= visible ? " is-hidden" : ""}`} aria-hidden={index >= visible || undefined}>
            <span className="alias-chip-text" title={value}>{value}</span>
            <button type="button" tabIndex={index >= visible ? -1 : undefined} aria-label={`移除別名：${value}`} onClick={() => remove(value, index)}>
              <X size={13} aria-hidden="true" />
            </button>
          </span>
        ))}
        <span ref={counter} style={{ minWidth: `${String(chips.length).length + 1}ch` }}
          className={`alias-count${showCount ? "" : " is-hidden"}`} title="從編輯別名查看完整清單"
          aria-hidden={!showCount || undefined}>
          +{Math.max(0, chips.length - visible)}<span className="sr-only"> 個別名，請從編輯別名查看</span>
        </span>
      </div>
      <Button ref={add} type="button" size="sm" className="alias-quick-add" icon={<Plus />} disabled={!canEdit}
        title={canEdit ? undefined : aliasEditNotice(reason)} aria-expanded={adding && canEdit}
        onClick={() => { setError(undefined); if (adding) closeAdd(); else setAdding(true); }}>新增別名</Button>
      <Button ref={manageRef} type="button" size="sm" className="alias-manage-button" icon={<Tag />}
        aria-label="編輯別名" title="編輯別名" onClick={onManage}>編輯別名</Button>
    </div>
    {(adding && canEdit || error) && <div className="alias-inline-add">
      {adding && canEdit && <AliasAddForm app={app} inputRef={input} onAdded={closeAdd} onCancel={closeAdd} />}
      {error && <p className="alias-error" role="alert">{error}</p>}
    </div>}
  </>;
}
