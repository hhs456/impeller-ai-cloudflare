export function createAssistantAnswerBuffer(
  initial: string,
  emit: (text: string) => void,
  replaceInitialOnFirstDelta = false
) {
  let value = initial;
  let firstDelta = true;

  return {
    get value() { return value; },
    append(text: string) {
      if (!text) return;
      value += text;
      emit(replaceInitialOnFirstDelta && firstDelta ? value : text);
      firstDelta = false;
    }
  };
}

export async function consumeSSEStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onData: (data: string) => void
) {
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  let done = false;

  const dispatch = () => {
    if (!dataLines.length) return;
    const data = dataLines.join("\n");
    dataLines = [];
    if (data === "[DONE]") done = true;
    else onData(data);
  };
  const processLine = (line: string) => {
    if (!line) {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    if (field !== "data") return;
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    dataLines.push(value);
  };

  try {
    while (!done) {
      const { done: ended, value } = await reader.read();
      if (ended) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      while (buffer) {
        const match = /[\r\n]/u.exec(buffer);
        if (!match || (match[0] === "\r" && match.index === buffer.length - 1)) break;
        const line = buffer.slice(0, match.index);
        const terminatorLength = match[0] === "\r" && buffer[match.index + 1] === "\n" ? 2 : 1;
        buffer = buffer.slice(match.index + terminatorLength);
        processLine(line);
        if (done) break;
      }
    }
    if (!done) {
      if (buffer.endsWith("\r")) {
        processLine(buffer.slice(0, -1));
        buffer = "";
      } else if (buffer) processLine(buffer);
      dispatch();
    }
    if (!done) throw new Error("上游 SSE 串流未正常終止。");
    await reader.cancel().catch(() => {});
  } catch (cause) {
    await reader.cancel(cause).catch(() => {});
    throw cause;
  } finally {
    try { reader.releaseLock(); } catch { /* reader may already be released */ }
  }
}

export function replaySavedToolEvents<T extends { order: number }>(events: T[], emit: (event: T) => void) {
  for (const event of [...events].sort((left, right) => left.order - right.order)) emit(event);
}
