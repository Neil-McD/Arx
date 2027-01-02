import { normalizeCharacterSlug } from "../shared/communityCharacters";
import { parseCommunityEventDateTimeInputValue } from "../shared/communityEventTime";
import { COMMUNITY_ATTACHMENT_MAX_COUNT } from "../shared/communityAttachmentPolicy";
import { MAX_INTERACTION_TEXT_CHARS } from "./communityInteractionBundlesCore";
import { textContainsEverybodyMentionToken } from "./communityMentionBroadcasts";

type ReadRoute = "members" | "member" | "changes" | "characters" | "channels" | "threads" | "thread" | "replies" | "courses" | "course" | "lessons" | "lesson" | "progress" | "pods" | "pod" | "events" | "event" | "room";
export type MemberRead = {
  route: ReadRoute;
  target: string;
  section: "shared" | "private";
  limit: number;
  cursor: string | null;
  from?: number;
  to?: number;
  occurrence?: number;
};
// The approval and the room a Mac write was made under.
type Posting = { postingId: string; channelId: string };
export type MemberWrite =
  | { route: "request_join"; target: string }
  | { route: "call_room_join"; target: string; occurrence: number }
  | { route: "post" | "reply"; target: string; text: string; attachments?: string[]; desktop?: Posting }
  | { route: "reaction"; target: string; type: "root" | "reply"; emoji: string; on: boolean; desktop?: Posting }
  | { route: "edit"; target: string; type: "root" | "reply"; text: string; expected: number | null; desktop: Posting }
  | { route: "mark"; target: string; through: number | null; desktop?: { readSyncId: string; channelId: string } }
  | { route: "done"; target: string; done: boolean };

const paths = {
  GET: {
    members: "members", "members/:": "member",
    changes: "changes", characters: "characters", pods: "pods", "pods/:": "pod", events: "events", "events/:": "event", "events/:/call_room": "room",
    channels: "channels", "channels/:/threads": "threads", "threads/:": "thread", "threads/:/replies": "replies",
    courses: "courses", "courses/:": "course", "courses/:/lessons": "lessons", "lessons/:": "lesson",
    "courses/:/progress": "progress",
  },
  POST: {
    "pods/:/request_join": "request_join", "events/:/call_room_join": "call_room_join",
    "channels/:/threads": "post", "threads/:/replies": "reply", reactions: "reaction", edits: "edit",
    "channels/:/mark_read": "mark", "lessons/:/progress": "done",
  },
} as const;

// Date.parse alone accepts local times and rolls invalid dates into the next month.
function timestamp(raw: unknown) {
  if (typeof raw !== "string") return null;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?)(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.exec(raw);
  if (!match || !parseCommunityEventDateTimeInputValue(match[1])) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function readRequest(path: string, target: string, search: string): MemberRead | null {
  const route = paths.GET[path as keyof typeof paths.GET];
  if (!Object.prototype.hasOwnProperty.call(paths.GET, path)) return null;
  const params = new URLSearchParams(search);
  const detail = route === "event" || route === "room";
  const page = !detail && !["thread", "course", "lesson", "pod", "member"].includes(route);
  const allowed = page ? ["cursor", "limit"] : [];
  if (route === "channels") allowed.push("section");
  if (route === "events") allowed.push("from", "to");
  if (detail) allowed.push("occurrence_starts_at");
  let invalid = false;
  params.forEach((_, key) => {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) invalid = true;
  });
  const raw = params.get("limit") ?? "20";
  const section = params.get("section") ?? "shared";
  if (invalid || !/^[1-9]\d?$/.test(raw) || Number(raw) > 50 || (section !== "shared" && section !== "private")) return null;
  const request: MemberRead = { route, target, section, limit: Number(raw), cursor: params.get("cursor") };
  if (detail) {
    const occurrence = timestamp(params.get("occurrence_starts_at"));
    if (occurrence === null) return null;
    request.occurrence = occurrence;
  }
  if (route === "events") {
    for (const key of ["from", "to"] as const) {
      if (!params.has(key)) continue;
      const ms = timestamp(params.get(key));
      if (ms === null) return null;
      request[key] = ms;
    }
  }
  return request;
}

// A desktop write names the approval behind it and the channel it was meant for.
const approvalPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const isApprovalId = (value: unknown): value is string => typeof value === "string" && approvalPattern.test(value);
const isId = (value: unknown): value is string => typeof value === "string" && !!value && value.length <= 128;
const isTarget = (value: unknown): value is "root" | "reply" => value === "root" || value === "reply";

function postingOf(body: Record<string, unknown>): Posting | null {
  const { posting_id: postingId, channel_id: channelId } = body;
  return isApprovalId(postingId) && isId(channelId) ? { postingId, channelId } : null;
}

// Optional, and each file once.
function fileIds(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  return Array.isArray(raw) && raw.length <= COMMUNITY_ATTACHMENT_MAX_COUNT && raw.every(isId) &&
    new Set(raw).size === raw.length ? raw : null;
}

// What a connected app may not write: a mention, an HTML tag or an embedded image.
const unsafeText = /(?:^|[^\p{L}\p{N}_])@[^\s]|<\/?[a-z!][^>]*>|!\[[^\]]*\]\(|\u0000/iu;
const unsafeParts = /(?<![\p{L}\p{N}_])@(?=\S)(?:[\p{L}\p{N}_]+(?:[.-]+[\p{L}\p{N}_]+)*)?|<\/?[a-z!][^>]*>|!\[[^\]]*\]\([^\n)]*\)?/giu;

// An edit may keep what its author already had there, and add none.
export function addsUnsafeText(next: string, before: string) {
  const parts = (text: string) => (text.match(unsafeParts) ?? []).map(part => part.startsWith("@") ? part.toLowerCase() : part);
  const remaining = new Map<string, number>();
  for (const part of parts(before)) remaining.set(part, (remaining.get(part) ?? 0) + 1);
  for (const part of parts(next)) {
    const count = remaining.get(part);
    if (!count) return true;
    remaining.set(part, count - 1);
  }
  return false;
}

// A single emoji, including skin tones, flags, keycaps and ZWJ sequences.
const emojiPattern = /^(?:\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)$/u;

function writeRequest(path: string, target: string, raw: string): MemberWrite | null {
  let body: Record<string, unknown>;
  try { body = JSON.parse(raw); } catch { return null; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const only = (...keys: string[]) => Object.keys(body).every(key => keys.includes(key));
  const route = paths.POST[path as keyof typeof paths.POST];
  switch (route) {
    case "request_join":
      return only() ? { route, target } : null;
    case "call_room_join": {
      const occurrence = timestamp(body.occurrence_starts_at);
      return only("occurrence_starts_at") && occurrence !== null ? { route, target, occurrence } : null;
    }
    case "post":
    case "reply": {
      if (!only("text", "posting_id", "channel_id", "attachment_ids") || typeof body.text !== "string") return null;
      const text = body.text.replace(/\r\n?/g, "\n").trim();
      const attachments = fileIds(body.attachment_ids);
      if (!attachments || (!text && !attachments.length) || text.length > MAX_INTERACTION_TEXT_CHARS ||
          textContainsEverybodyMentionToken(text) || unsafeText.test(text)) return null;
      if (only("text")) return { route, target, text };
      const desktop = postingOf(body);
      return desktop && { route, target, text, ...(attachments.length ? { attachments } : {}), desktop };
    }
    case "edit": {
      const { target_type: type, target_id: id, expected_edited_at_ms: expected } = body;
      const desktop = postingOf(body);
      if (!only("target_type", "target_id", "text", "posting_id", "channel_id", "expected_edited_at_ms") || !desktop ||
          !isTarget(type) || !isId(id) || typeof body.text !== "string" ||
          (expected !== null && !(typeof expected === "number" && Number.isSafeInteger(expected) && expected >= 0))) return null;
      const text = body.text.replace(/\r\n?/g, "\n").trim();
      return text && text.length <= MAX_INTERACTION_TEXT_CHARS && !text.includes("\0")
        ? { route, target: id, type, text, expected, desktop } : null;
    }
    case "reaction": {
      const { target_type: type, target_id: id, emoji, on } = body;
      if (!only("target_type", "target_id", "emoji", "on", "posting_id", "channel_id") || !isTarget(type) ||
          typeof id !== "string" || !id || typeof on !== "boolean" ||
          typeof emoji !== "string" || emoji.length > 32 || !emojiPattern.test(emoji)) return null;
      const reaction = { route, target: id, type, emoji, on };
      if (only("target_type", "target_id", "emoji", "on")) return reaction;
      const desktop = postingOf(body);
      return desktop && { ...reaction, desktop };
    }
    case "mark": {
      const through = body.through_at_ms;
      if (!only("through_at_ms", "channel_id", "read_sync_id") || (through !== undefined &&
          (typeof through !== "number" || !Number.isSafeInteger(through) || through < 0))) return null;
      if (only("through_at_ms")) return { route, target, through: through ?? null };
      const { read_sync_id: readSyncId, channel_id: channelId } = body;
      if (!through || !isApprovalId(readSyncId) || !isId(channelId)) return null;
      return { route, target, through, desktop: { readSyncId, channelId } };
    }
    case "done":
      return only("done") && typeof body.done === "boolean" ? { route, target, done: body.done } : null;
    default:
      return null;
  }
}

export function parseMemberRequest(input: {
  method: "GET" | "POST"; path: string; search: string; body: string; key: string;
}) {
  const parts = input.path.split("/");
  let target = "";
  if (parts.length > 1) {
    try { target = decodeURIComponent(parts[1]); } catch { return null; }
    if (!target || target.trim() !== target || target.includes("/")) return null;
    parts[1] = ":";
  }
  const path = parts.join("/");
  if (input.method === "GET") return readRequest(path, target, input.search);
  if (input.search || !/^[\x20-\x7e]{1,128}$/.test(input.key)) return null;
  return writeRequest(path, target, input.body);
}

export type GuideRequest =
  | { route: "guide/thread" | "guide/approvals"; limit: number; cursor: string | null; section: "shared"; target: string; character?: string }
  | { route: "guide/turn"; target: string }
  | { route: "guide/start"; text: string; expectedThread?: string; character?: string; surface?: unknown }
  | { route: "guide/answer"; target: string; answer: "yes" | "no" };

export function parseGuideRequest(input: Parameters<typeof parseMemberRequest>[0]): GuideRequest | null {
  const { path, search, method } = input;
  if (method === "GET") {
    if (path === "guide/thread" || path === "guide/approvals") {
      const params = new URLSearchParams(search);
      const rawChars = params.getAll("character");
      if (rawChars.length > 1) return null;
      let character: string | undefined;
      if (rawChars.length === 1) {
        const slug = normalizeCharacterSlug(rawChars[0]);
        if (!slug) return null;
        character = slug;
        params.delete("character");
      }
      const restSearch = params.toString();
      const page = readRequest("courses", "", restSearch ? `?${restSearch}` : "");
      return page && {
        route: path, target: "", section: "shared", limit: page.limit, cursor: page.cursor,
        ...(character ? { character } : {}),
      };
    }
    const id = /^guide\/turns\/([^/]+)$/.exec(path)?.[1];
    return id && !search ? { route: "guide/turn", target: id } : null;
  }
  if (search || !/^[\x20-\x7e]{1,128}$/.test(input.key)) return null;
  let body;
  try { body = JSON.parse(input.body); } catch { return null; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (path === "guide/turns") {
    if (Object.keys(body).some(k => k !== "text" && k !== "surface_context" && k !== "character" && k !== "expected_thread") || typeof body.text !== "string") return null;
    let character: string | undefined;
    if (body.expected_thread !== undefined && (typeof body.expected_thread !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(body.expected_thread))) return null;
    if (body.character !== undefined) {
      const slug = normalizeCharacterSlug(body.character);
      if (!slug) return null;
      character = slug;
    }
    const text = body.text.replace(/\r\n?/g, "\n").trim();
    return text && text.length <= 4000 && !text.includes("\0")
      ? { route: "guide/start", text, ...(body.expected_thread ? { expectedThread: body.expected_thread } : {}), ...(character ? { character } : {}), surface: body.surface_context } : null;
  }
  const id = /^guide\/approvals\/([^/]+)\/answer$/.exec(path)?.[1];
  return id && Object.keys(body).length === 1 && (body.answer === "yes" || body.answer === "no")
    ? { route: "guide/answer", target: id, answer: body.answer } : null;
}
