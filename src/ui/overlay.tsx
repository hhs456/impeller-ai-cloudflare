import { Check, ChevronDown, Search, X } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { Button } from "./primitives";
import type { ConfirmRequest, DialogRequest, PromptRequest } from "../lib/useDialogs";

const FOCUSABLE = 'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

function isTopDialog(container: HTMLElement | null) {
  const scrim = container?.closest(".dialog-scrim");
  return !scrim || [...document.querySelectorAll(".dialog-scrim")].at(-1) === scrim;
}

function useFocusTrap(ref: RefObject<HTMLElement | null>, active: boolean) {
  useEffect(() => {
    if (!active) return;
    const container = ref.current;
    const previous = document.activeElement as HTMLElement | null;
    const target = container?.querySelector<HTMLElement>("[data-autofocus]") ?? container?.querySelector<HTMLElement>(FOCUSABLE);
    target?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || !container || !isTopDialog(container)) return;
      const nodes = [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((node) => node.offsetParent !== null);
      if (!nodes.length) return;
      const first = nodes[0]!;
      const last = nodes[nodes.length - 1]!;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      previous?.focus?.();
    };
  }, [active, ref]);
}

function useScrollLock(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const body = document.body;
    const previous = body.style.overflow;
    body.style.overflow = "hidden";
    return () => { body.style.overflow = previous; };
  }, [active]);
}

export function Dialog({
  title,
  description,
  eyebrow,
  onClose,
  children,
  footer,
  size = "md"
}: {
  title: ReactNode;
  description?: ReactNode;
  eyebrow?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg" | "xl";
}) {
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(panel, true);
  useScrollLock(true);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && isTopDialog(panel.current)) { event.stopPropagation(); onClose(); }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return createPortal(
    <div className="dialog-scrim" onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className={`dialog dialog-${size}`} role="dialog" aria-modal="true" aria-labelledby={titleId} ref={panel}>
        <header className="dialog-head">
          <div>
            {eyebrow && <span className="eyebrow">{eyebrow}</span>}
            <h2 id={titleId}>{title}</h2>
            {description && <p>{description}</p>}
          </div>
          <button className="icon-btn icon-btn-ghost icon-btn-md" onClick={onClose} aria-label="關閉">
            <X size={17} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </header>
        <div className="dialog-body">{children}</div>
        {footer && <footer className="dialog-foot">{footer}</footer>}
      </div>
    </div>,
    document.body
  );
}

export function Menu({
  icon,
  ariaLabel,
  label,
  title,
  children,
  align = "end",
  placement = "down",
  width = 208,
  triggerClassName = "",
  panelClassName = "",
  viewportBounded = false
}: {
  icon: ReactNode;
  ariaLabel: string;
  label?: string;
  title?: string;
  children: (close: () => void) => ReactNode;
  align?: "start" | "end";
  placement?: "down" | "up";
  width?: number;
  triggerClassName?: string;
  panelClassName?: string;
  viewportBounded?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [boundedPosition, setBoundedPosition] = useState<CSSProperties>({});
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const updateBoundedPosition = useCallback(() => {
    const rect = trigger.current?.getBoundingClientRect();
    if (!rect) return;
    const containerRect = wrap.current?.closest<HTMLElement>(".chat-panel")?.getBoundingClientRect();
    const rightEdge = Math.min(window.innerWidth - 8, containerRect?.right ?? window.innerWidth - 8);
    const left = Math.max(8, containerRect?.left ?? 8, Math.min(rect.left, rightEdge - width));
    const panelWidth = Math.max(1, Math.min(width, rightEdge - left));
    setBoundedPosition({
      position: "fixed",
      left,
      width: panelWidth,
      ...(placement === "up"
        ? { bottom: window.innerHeight - rect.top + 5 }
        : { top: rect.bottom + 5 })
    });
  }, [placement, width]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!wrap.current?.contains(target) && !panel.current?.contains(target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !viewportBounded) return;
    updateBoundedPosition();
    window.addEventListener("resize", updateBoundedPosition);
    window.addEventListener("scroll", updateBoundedPosition, true);
    return () => {
      window.removeEventListener("resize", updateBoundedPosition);
      window.removeEventListener("scroll", updateBoundedPosition, true);
    };
  }, [open, updateBoundedPosition, viewportBounded]);

  const menuPanel = open && (
    <div
      ref={panel}
      role="menu"
      className={`menu-panel menu-${align} menu-${placement} ${viewportBounded ? "menu-panel-bounded" : ""} ${panelClassName}`}
      style={viewportBounded ? boundedPosition : { width }}
    >
      {children(close)}
    </div>
  );

  return (
    <div className="menu-wrap" ref={wrap}>
      <button
        ref={trigger}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`menu-trigger ${open ? "is-open" : ""} ${triggerClassName}`}
        title={title}
        onClick={() => {
          if (open) setOpen(false);
          else {
            if (viewportBounded) updateBoundedPosition();
            setOpen(true);
          }
        }}
      >
        {icon}
        {label && <span className="menu-trigger-label">{label}</span>}
      </button>
      {viewportBounded && menuPanel ? createPortal(menuPanel, document.body) : menuPanel}
    </div>
  );
}

export function MenuItem({
  icon,
  children,
  onClick,
  tone = "neutral",
  disabled,
  hint
}: {
  icon?: ReactNode;
  children: ReactNode;
  onClick?: () => void;
  tone?: "neutral" | "danger";
  disabled?: boolean;
  hint?: ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className={`menu-item menu-item-${tone}`}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
      <span>{children}</span>
      {hint && <small>{hint}</small>}
    </button>
  );
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <span className="menu-label">{children}</span>;
}

export function MenuSeparator() {
  return <span className="menu-sep" role="separator" />;
}

export type SelectOption<T extends string> = {
  value: T;
  label: string;
  description?: string;
  detail?: ReactNode;
  group?: string;
  disabled?: boolean;
};

export function Select<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder = "選擇",
  searchable = false,
  size = "md",
  align = "start",
  panelWidth = 260,
  emptyText = "找不到項目",
  trailing
}: {
  value: T | "";
  options: SelectOption<T>[];
  onChange: (next: T) => void;
  ariaLabel: string;
  placeholder?: string;
  searchable?: boolean;
  size?: "sm" | "md";
  align?: "start" | "end";
  panelWidth?: number;
  emptyText?: string;
  trailing?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [cursor, setCursor] = useState(0);
  const wrap = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const selected = options.find((option) => option.value === value);

  const visible = searchable && filter.trim()
    ? options.filter((option) => `${option.label} ${option.description ?? ""}`.toLowerCase().includes(filter.trim().toLowerCase()))
    : options;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  useEffect(() => { if (open) { setFilter(""); setCursor(Math.max(0, visible.findIndex((option) => option.value === value))); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const node = list.current?.querySelector<HTMLElement>('[data-cursor="true"]');
    node?.scrollIntoView({ block: "nearest" });
  }, [cursor, visible.length]);

  const pick = (option: SelectOption<T>) => {
    if (option.disabled) return;
    onChange(option.value);
    setOpen(false);
  };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) { event.preventDefault(); setOpen(true); }
      return;
    }
    if (event.key === "Escape") { event.preventDefault(); setOpen(false); return; }
    if (event.key === "ArrowDown") { event.preventDefault(); setCursor((current) => Math.min(visible.length - 1, current + 1)); return; }
    if (event.key === "ArrowUp") { event.preventDefault(); setCursor((current) => Math.max(0, current - 1)); return; }
    if (event.key === "Home") { event.preventDefault(); setCursor(0); return; }
    if (event.key === "End") { event.preventDefault(); setCursor(visible.length - 1); return; }
    if (event.key === "Enter") {
      event.preventDefault();
      const option = visible[cursor];
      if (option) pick(option);
    }
  };

  let lastGroup: string | undefined;

  return (
    <div className={`select-wrap select-size-${size}`} ref={wrap} onKeyDown={onKeyDown}>
      <button
        type="button"
        className={`select-trigger ${open ? "is-open" : ""}`}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <span className={`select-value ${selected ? "" : "is-placeholder"}`}>{selected?.label ?? placeholder}</span>
        {trailing}
        <ChevronDown size={15} strokeWidth={2} aria-hidden="true" className={`select-caret ${open ? "up" : ""}`} />
      </button>
      {open && (
        <div className={`select-panel menu-${align}`} style={{ width: panelWidth }}>
          {searchable && (
            <div className="select-search">
              <Search size={14} strokeWidth={2} aria-hidden="true" />
              <input autoFocus value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="搜尋…" />
            </div>
          )}
          <div className="select-list" ref={list} role="listbox" aria-label={ariaLabel}>
            {visible.length === 0 && <span className="select-empty">{emptyText}</span>}
            {visible.map((option, index) => {
              const header = option.group && option.group !== lastGroup ? option.group : null;
              lastGroup = option.group;
              return (
                <div key={option.value}>
                  {header && <span className="select-group">{header}</span>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={option.value === value}
                    data-cursor={index === cursor}
                    className={`select-option ${option.value === value ? "is-selected" : ""} ${index === cursor ? "is-cursor" : ""} ${option.disabled ? "is-disabled" : ""}`}
                    onClick={() => pick(option)}
                    onPointerEnter={() => setCursor(index)}
                  >
                    <span className="select-option-copy">
                      <b>{option.label}</b>
                      {option.description && <small>{option.description}</small>}
                    </span>
                    {option.detail}
                    {option.value === value && <Check size={14} strokeWidth={2.4} aria-hidden="true" className="select-check" />}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function DialogHost({
  request,
  settle
}: {
  request: DialogRequest | null;
  settle: (value: string | boolean | null) => void;
}) {
  if (!request) return null;
  if (request.kind === "prompt") return <PromptDialog request={request} settle={settle} />;
  if (request.kind === "choice") return (
    <Dialog eyebrow={request.eyebrow ?? "Wiki 連結"} title={request.title} description={request.description} onClose={() => settle(null)}
      footer={<Button variant="ghost" onClick={() => settle(null)}>取消</Button>}>
      <div className="wiki-choices">
        {request.options.map(({ id, path }, index) => (
          <Button key={id} variant="secondary" data-autofocus={index === 0 ? true : undefined} onClick={() => settle(id)}>{path}</Button>
        ))}
      </div>
    </Dialog>
  );
  return <ConfirmDialog request={request} settle={settle} />;
}

function PromptDialog({ request, settle }: { request: PromptRequest; settle: (value: string | boolean | null) => void }) {
  const [value, setValue] = useState(request.initialValue ?? "");
  const inputId = useId();
  const trimmed = value.trim();
  const submit = () => settle(trimmed ? trimmed : null);

  return (
    <Dialog
      eyebrow="輸入"
      title={request.title}
      description={request.description}
      onClose={() => settle(null)}
      footer={<>
        <Button variant="ghost" onClick={() => settle(null)}>取消</Button>
        <Button variant="primary" disabled={!trimmed} onClick={submit}>確定</Button>
      </>}
    >
      <div className="field">
        <div className="field-head"><label htmlFor={inputId}>{request.label}</label></div>
        {request.multiline
          ? <textarea
              id={inputId}
              rows={5}
              data-autofocus
              value={value}
              maxLength={request.maxLength}
              placeholder={request.placeholder}
              onChange={(event) => setValue(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit(); }}
            />
          : <input
              id={inputId}
              data-autofocus
              value={value}
              maxLength={request.maxLength}
              placeholder={request.placeholder}
              onChange={(event) => setValue(event.target.value)}
              onKeyDown={(event) => { if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) submit(); }}
            />}
        {request.hint && <p className="field-hint">{request.hint}</p>}
      </div>
    </Dialog>
  );
}

function ConfirmDialog({ request, settle }: { request: ConfirmRequest; settle: (value: string | boolean | null) => void }) {
  return (
    <Dialog
      eyebrow="確認"
      title={request.title}
      description={request.description}
      size="sm"
      onClose={() => settle(false)}
      footer={<>
        <Button variant="ghost" onClick={() => settle(false)}>{request.cancelLabel ?? "取消"}</Button>
        <Button variant={request.tone === "danger" ? "danger" : "primary"} onClick={() => settle(true)} data-autofocus>
          {request.confirmLabel ?? "確定"}
        </Button>
      </>}
    >
      <p className="dialog-note">
        {request.note ?? (request.tone === "danger"
          ? "此動作會移除資料且無法復原，建議先完成匯出備份。"
          : "確認後才會套用到此工作區。")}
      </p>
    </Dialog>
  );
}
