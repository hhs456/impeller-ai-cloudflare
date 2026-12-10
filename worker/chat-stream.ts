export function createAssistantAnswerBuffer(
  initial: string,
  defer: boolean,
  emit: (text: string) => void
) {
  let value = initial;
  let flushed = false;

  return {
    get value() { return value; },
    append(text: string) {
      if (!text) return;
      value += text;
      if (!defer) emit(text);
    },
    flush() {
      if (defer && !flushed && value) emit(value);
      flushed = true;
    }
  };
}

export function replaySavedToolEvents<T extends { order: number }>(events: T[], emit: (event: T) => void) {
  for (const event of [...events].sort((left, right) => left.order - right.order)) emit(event);
}
