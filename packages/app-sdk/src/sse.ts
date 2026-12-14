export type RawSseMessage = {
  id: string | null;
  event: string;
  data: string;
};

/**
 * Zero-dependency Server-Sent Events parser over `fetch()` ReadableStream.
 * Avoids native `EventSource` so bearer member tokens stay strictly in the
 * `Authorization` header and never enter URL query strings.
 */
export async function parseSseStream(
  body: ReadableStream<Uint8Array>,
  onMessage: (message: RawSseMessage) => void | Promise<void>,
): Promise<{ lastEventId: string | null }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "message";
  let eventId: string | null = null;
  let lastEventId: string | null = null;
  let dataLines: string[] = [];

  const flush = async () => {
    if (dataLines.length === 0) {
      eventName = "message";
      eventId = null;
      return;
    }
    const id = eventId;
    if (id !== null) lastEventId = id;
    const message: RawSseMessage = {
      id,
      event: eventName || "message",
      data: dataLines.join("\n"),
    };
    eventName = "message";
    eventId = null;
    dataLines = [];
    await onMessage(message);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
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
    buffer += decoder.decode();
    if (buffer.trim()) {
      const trailing = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      if (trailing.startsWith("data:")) {
        let val = trailing.slice(5);
        if (val.startsWith(" ")) val = val.slice(1);
        dataLines.push(val);
      }
    }
    await flush();
  } finally {
    reader.releaseLock();
  }
  return { lastEventId };
}
