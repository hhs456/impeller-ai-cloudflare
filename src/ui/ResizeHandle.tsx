import { useCallback, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";

export function ResizeHandle({
  side,
  width,
  onResize,
  onReset,
  ariaLabel
}: {
  side: "start" | "end";
  width: number;
  onResize: (next: number) => void;
  onReset: () => void;
  ariaLabel: string;
}) {
  const origin = useRef<{ x: number; width: number } | null>(null);
  const [active, setActive] = useState(false);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    origin.current = { x: event.clientX, width };
    setActive(true);
    document.body.classList.add("is-resizing");
  }, []);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const start = origin.current;
    if (!start) return;
    const delta = event.clientX - start.x;
    onResize(side === "start" ? start.width + delta : start.width - delta);
  }, [onResize, side]);

  const end = useCallback(() => {
    origin.current = null;
    setActive(false);
    document.body.classList.remove("is-resizing");
  }, []);

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 48 : 16;
    if (event.key === "ArrowLeft") { event.preventDefault(); onResize(width + (side === "start" ? -step : step)); }
    else if (event.key === "ArrowRight") { event.preventDefault(); onResize(width + (side === "start" ? step : -step)); }
    else if (event.key === "Enter") { event.preventDefault(); onReset(); }
  }, [onResize, onReset, side, width]);

  return (
    <div
      className={`resize-handle ${active ? "is-active" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    />
  );
}
