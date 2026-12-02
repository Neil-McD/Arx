// The chat people type during a Polynet Room call, as Cloudflare RealtimeKit
// exports it after the call. It is kept with the call (Knowledge → Calls) and,
// on Chief of Staff, read alongside the transcript when the recap is written.

export type CallChatMessage = {
  at_ms: number;
  name: string;
  text: string;
};

export const CALL_CHAT_MAX_MESSAGES = 500;
export const CALL_CHAT_MAX_TEXT_CHARS = 2_000;
export const CALL_CHAT_MAX_NAME_CHARS = 80;
const CALL_CHAT_MODEL_MAX_CHARS = 12_000;

// Full CSV parser: quoted fields may contain commas, quotes and line breaks.
export function parseCsvRecords(raw: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const text = String(raw ?? "").replace(/^﻿/, "");
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim().length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim().length > 0)) rows.push(row);
  return rows;
}

function cleanName(value: unknown): string {
  const name = String(value ?? "").replace(/\s+/g, " ").trim().slice(0, CALL_CHAT_MAX_NAME_CHARS);
  return name || "Participant";
}

function cleanText(value: unknown): string {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim()
    .slice(0, CALL_CHAT_MAX_TEXT_CHARS);
}

function readTimeMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  const rawText = String(value ?? "").trim();
  if (!rawText) return null;
  const numeric = Number(rawText);
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
  }
  const parsed = Date.parse(rawText);
  return Number.isFinite(parsed) ? parsed : null;
}

function isTextType(value: unknown): boolean {
  const kind = String(value ?? "").trim().toLowerCase();
  return !kind || kind === "text" || kind === "text_message" || kind === "textmessage";
}

// A private message (sent to named people) never leaves the call.
function isPrivate(record: Record<string, unknown>): boolean {
  const targets = record.targetUserIds ?? record.target_user_ids;
  return Array.isArray(targets) ? targets.length > 0 : Boolean(String(targets ?? "").trim());
}

function fromRecord(record: Record<string, unknown>): CallChatMessage | null {
  if (!isTextType(record.payloadType ?? record.payload_type ?? record.type)) return null;
  if (isPrivate(record)) return null;
  const text = cleanText(record.payload ?? record.message ?? record.text ?? record.content);
  if (!text) return null;
  const at = readTimeMs(record.createdAt ?? record.created_at ?? record.timeMs ?? record.time ?? record.timestamp);
  if (at === null) return null;
  return {
    at_ms: at,
    name: cleanName(record.displayName ?? record.display_name ?? record.name ?? record.sender),
    text,
  };
}

function finish(messages: CallChatMessage[]): CallChatMessage[] {
  return messages
    .sort((a, b) => a.at_ms - b.at_ms)
    .slice(0, CALL_CHAT_MAX_MESSAGES);
}

// Accepts the CSV chat dump (columns by header name: displayName, payloadType,
// payload, createdAt, …) or a JSON export (array, or { messages | chat | data }).
// Keeps public text messages only.
export function parseRealtimeKitChatExport(raw: string): CallChatMessage[] {
  const trimmed = String(raw ?? "").replace(/^﻿/, "").trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed: any = JSON.parse(trimmed);
      const list: unknown = Array.isArray(parsed)
        ? parsed
        : parsed?.messages ?? parsed?.chat ?? parsed?.data?.messages ?? parsed?.data;
      if (Array.isArray(list)) {
        return finish(
          list
            .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
            .map(fromRecord)
            .filter((item): item is CallChatMessage => item !== null),
        );
      }
      return [];
    } catch {
      // Not JSON after all: fall through to CSV.
    }
  }

  const rows = parseCsvRecords(trimmed);
  if (rows.length < 2) return [];
  const header = rows[0]!.map((cell) => cell.trim());
  const messages: CallChatMessage[] = [];
  for (const cells of rows.slice(1)) {
    const record: Record<string, unknown> = {};
    header.forEach((key, index) => {
      if (key) record[key] = cells[index] ?? "";
    });
    const message = fromRecord(record);
    if (message) messages.push(message);
  }
  return finish(messages);
}

function clockLabel(atMs: number, startedAtMs: number): string {
  const totalSeconds = Math.max(0, Math.floor((atMs - startedAtMs) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

// "[mm:ss] Name: text" lines for the recap model, bounded.
export function formatCallChatForModel(messages: CallChatMessage[], startedAtMs: number): string {
  const lines: string[] = [];
  let used = 0;
  for (const message of messages) {
    const line = `[${clockLabel(message.at_ms, startedAtMs)}] ${message.name}: ${message.text.replace(/\n+/g, " ")}`;
    if (used + line.length + 1 > CALL_CHAT_MODEL_MAX_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n");
}
