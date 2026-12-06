import { Loader2 } from "lucide-react";
import { cloneElement, isValidElement } from "react";
import type { ComponentProps, ReactElement, ReactNode } from "react";

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "accent";
type ButtonSize = "sm" | "md" | "lg";

export function Spinner({ size = 14 }: { size?: number }) {
  return <Loader2 size={size} strokeWidth={2.2} className="spin" aria-hidden="true" />;
}

export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  icon,
  trailing,
  children,
  className = "",
  disabled,
  ...rest
}: ComponentProps<"button"> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
  trailing?: ReactNode;
}) {
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      className={`btn btn-${variant} btn-${size} ${loading ? "is-loading" : ""} ${className}`}
    >
      {loading ? <Spinner /> : icon ? withSize(icon, 15) : null}
      <span className="btn-label">{children}</span>
      {trailing && !loading ? <span className="btn-trailing">{trailing}</span> : null}
    </button>
  );
}

export function IconButton({
  label,
  icon,
  variant = "ghost",
  size = "md",
  className = "",
  ...rest
}: Omit<ComponentProps<"button">, "children"> & {
  label: string;
  icon: ReactNode;
  variant?: ButtonVariant;
  size?: ButtonSize;
}) {
  return (
    <button {...rest} title={label} aria-label={label} className={`icon-btn icon-btn-${variant} icon-btn-${size} ${className}`}>
      {withSize(icon, size === "sm" ? 15 : 17)}
    </button>
  );
}

export function withSize(node: ReactNode, size: number): ReactNode {
  if (isValidElement(node)) {
    const props = node.props as Record<string, unknown>;
    if (!("size" in props) && !("width" in props)) return cloneElement(node as ReactElement<Record<string, unknown>>, { size });
  }
  return node;
}

export function Badge({
  tone = "neutral",
  children,
  className = "",
  dot = false
}: {
  tone?: "neutral" | "success" | "warning" | "danger" | "accent" | "info";
  children: ReactNode;
  className?: string;
  dot?: boolean;
}) {
  return (
    <span className={`badge badge-${tone} ${className}`}>
      {dot && <i className="badge-dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

export function Field({
  label,
  hint,
  trailing,
  htmlFor,
  children,
  className = ""
}: {
  label: ReactNode;
  hint?: ReactNode;
  trailing?: ReactNode;
  htmlFor?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`field ${className}`}>
      <div className="field-head">
        <label htmlFor={htmlFor}>{label}</label>
        {trailing}
      </div>
      {children}
      {hint && <p className="field-hint">{hint}</p>}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  description,
  disabled,
  id
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  id?: string;
}) {
  return (
    <label className={`toggle ${disabled ? "is-disabled" : ""}`} {...(id ? { id } : {})}>
      <span className="toggle-copy">
        <b>{label}</b>
        {description && <small>{description}</small>}
      </span>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="toggle-track" aria-hidden="true"><span className="toggle-thumb" /></span>
    </label>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  size = "md",
  ariaLabel
}: {
  value: T;
  options: Array<{ value: T; label: ReactNode; title?: string }>;
  onChange: (next: T) => void;
  size?: "sm" | "md";
  ariaLabel: string;
}) {
  return (
    <div className={`segmented segmented-${size}`} role="tablist" aria-label={ariaLabel}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="tab"
          aria-selected={value === option.value}
          title={option.title}
          className={value === option.value ? "active" : ""}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Skeleton({ className = "", width, height }: { className?: string; width?: number | string; height?: number | string }) {
  return <span className={`skeleton ${className}`} style={{ width, height }} aria-hidden="true" />;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false
}: {
  icon: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={`empty-state ${compact ? "is-compact" : ""}`}>
      <span className="empty-icon">{withSize(icon, compact ? 20 : 24)}</span>
      <b>{title}</b>
      {description && <p>{description}</p>}
      {action}
    </div>
  );
}

export function ProgressBar({ value, max = 2 }: { value: number; max?: number }) {
  const ratio = Math.max(0, Math.min(1, value / max));
  return (
    <span className="progress" aria-hidden="true">
      <span style={{ width: `${ratio * 100}%` }} />
    </span>
  );
}
