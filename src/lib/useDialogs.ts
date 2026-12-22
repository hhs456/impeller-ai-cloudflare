import { useCallback, useRef, useState } from "react";

export type PromptRequest = {
  kind: "prompt";
  title: string;
  description?: string;
  label: string;
  initialValue?: string;
  placeholder?: string;
  hint?: string;
  multiline?: boolean;
  maxLength?: number;
};

export type ConfirmRequest = {
  kind: "confirm";
  title: string;
  description?: string;
  note?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "neutral" | "danger";
};

export type ChoiceRequest = {
  kind: "choice";
  eyebrow?: string;
  title: string;
  description: string;
  options: Array<{ id: string; path: string }>;
};

export type DialogRequest = PromptRequest | ConfirmRequest | ChoiceRequest;

type Resolve = (value: string | boolean | null) => void;

export function useDialogs() {
  const [request, setRequest] = useState<DialogRequest | null>(null);
  const resolver = useRef<Resolve | null>(null);

  const settle = useCallback((value: string | boolean | null) => {
    const finish = resolver.current;
    resolver.current = null;
    setRequest(null);
    finish?.(value);
  }, []);

  const open = useCallback((next: DialogRequest) => {
    resolver.current?.(null);
    setRequest(next);
    return new Promise<string | boolean | null>((resolve) => { resolver.current = resolve; });
  }, []);

  const prompt = useCallback(async (options: Omit<PromptRequest, "kind">) => {
    const value = await open({ ...options, kind: "prompt" });
    return typeof value === "string" ? value : null;
  }, [open]);

  const confirm = useCallback(async (options: Omit<ConfirmRequest, "kind">) => {
    return (await open({ ...options, kind: "confirm" })) === true;
  }, [open]);

  const choose = useCallback(async (options: Omit<ChoiceRequest, "kind">) => {
    const value = await open({ ...options, kind: "choice" });
    return typeof value === "string" ? value : null;
  }, [open]);

  return { request, settle, prompt, confirm, choose };
}
