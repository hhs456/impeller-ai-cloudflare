import { AlertTriangle, CheckCircle2, Info, X, XOctagon } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";

export type ToastTone = "info" | "success" | "warning" | "error";

export type ToastInput = { tone?: ToastTone; title: string; detail?: string; duration?: number };
type Toast = Required<Omit<ToastInput, "detail">> & { id: number; detail?: string };

const LIFESPAN: Record<ToastTone, number> = { info: 4200, success: 3800, warning: 6000, error: 8000 };
const ICONS = { info: Info, success: CheckCircle2, warning: AlertTriangle, error: XOctagon } as const;

const ToastContext = createContext<(toast: ToastInput) => void>(() => {});

export function useToast() {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const counter = useRef(0);
  const timers = useRef(new Map<number, number>());

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
    const timer = timers.current.get(id);
    if (timer) {
      window.clearTimeout(timer);
      timers.current.delete(id);
    }
  }, []);

  const push = useCallback((input: ToastInput) => {
    counter.current += 1;
    const id = counter.current;
    const tone = input.tone ?? "info";
    const toast: Toast = { id, tone, title: input.title, detail: input.detail, duration: input.duration ?? LIFESPAN[tone] };
    setToasts((current) => [...current.slice(-3), toast]);
    timers.current.set(id, window.setTimeout(() => dismiss(id), toast.duration));
  }, [dismiss]);

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach((timer) => window.clearTimeout(timer));
  }, []);

  const value = useMemo(() => push, [push]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-host" role="region" aria-label="通知" aria-live="polite">
        {toasts.map((toast) => {
          const Icon = ICONS[toast.tone];
          return (
            <div className={`toast toast-${toast.tone}`} key={toast.id}>
              <Icon size={16} strokeWidth={1.9} aria-hidden="true" />
              <div className="toast-copy">
                <b>{toast.title}</b>
                {toast.detail && <span>{toast.detail}</span>}
              </div>
              <button className="toast-close" onClick={() => dismiss(toast.id)} aria-label="關閉通知">
                <X size={14} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}
