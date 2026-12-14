export type RawSseMessage = {
  id: string | null;
  event: string;
  data: string;
};

export type ParseSseStreamOptions = {
  signal?: AbortSignal;
  onEventId?: (id: string) => void;
  shouldStop?: () => boolean;
};

export class SseCallbackError extends Error {
  readonly cause: unknown;
  constructor(cause: unknown) {
    super("SSE message callback threw.");
    this.name = "SseCallbackError";
    this.cause = cause;
  }
}

/**
 * Zero-dependency Server-Sent Events parser over `fetch()` ReadableStream.
 * Avoids native `EventSource` so bearer member tokens stay strictly in the
 * `Authorization` header and never enter URL query strings.
 */
export async function parseSseStream(
  body: ReadableStream<Uint8Array>,
  onMessage: (message: RawSseMessage) => void | Promise<void>,
  options?: ParseSseStreamOptions,
): Promise<{ lastEventId: string | null }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const signal = options?.signal;
  let buffer = "";
  let eventName = "message";
  let eventId: string | null = null;
  let lastEventId: string | null = null;
  let dataLines: string[] = [];
  let stopped = false;

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      reader.releaseLock();
      throw signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  const flush = async () => {
    if (dataLines.length === 0) {
      eventName = "message";
      eventId = null;
      return;
    }
    const id = eventId;
    const message: RawSseMessage = {
      id,
      event: eventName || "message",
      data: dataLines.join("\n"),
    };
    eventName = "message";
    eventId = null;
    dataLines = [];
    try {
      await onMessage(message);
    } catch (err) {
      throw new SseCallbackError(err);
    }
    if (id !== null) {
      lastEventId = id;
      options?.onEventId?.(id);
    }
    if (options?.shouldStop?.()) {
      stopped = true;
      await reader.cancel().catch(() => {});
    }
  };

  try {
    while (!stopped) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
      }
      const { value, done } = await reader.read();
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
      }
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx: number;
      while (!stopped && (newlineIdx = buffer.indexOf("\n")) !== -1) {
        let line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          await flush();
          continue;
        }
        if (line.startsWith(":")) continue; // Comment / keepalive
        const colonIdx = line.indexOf(":");
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let rawVal = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
        if (rawVal.startsWith(" ")) rawVal = rawVal.slice(1);
        if (field === "event") {
          eventName = rawVal;
        } else if (field === "data") {
          dataLines.push(rawVal);
        } else if (field === "id" && !rawVal.includes("\0")) {
          eventId = rawVal;
        }
      }
    }
    // Per SSE specification, any unterminated trailing frame without a blank-line
    // boundary is discarded so truncated/broken streams never dispatch partial data.
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    if (stopped) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
  return { lastEventId };
}
