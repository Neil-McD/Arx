import { MAX_INTERACTION_TEXT_CHARS } from "./communityInteractionBundlesCore";
import { textContainsEverybodyMentionToken } from "./communityMentionBroadcasts";

type ReadRoute = "channels" | "threads" | "thread" | "replies" | "courses" | "course" | "lessons" | "lesson" | "progress";
export type MemberRead = {
  route: ReadRoute;
  target: string;
  section: "shared" | "private";
  limit: number;
  cursor: string | null;
};
export type MemberWrite =
  | { route: "post" | "reply"; target: string; text: string }
  | { route: "reaction"; target: string; type: "root" | "reply"; emoji: string; on: boolean }
  | { route: "mark"; target: string; through: number | null }
  | { route: "done"; target: string; done: boolean };

const paths = {
  GET: {
    channels: "channels", "channels/:/threads": "threads", "threads/:": "thread", "threads/:/replies": "replies",
    courses: "courses", "courses/:": "course", "courses/:/lessons": "lessons", "lessons/:": "lesson",
    "courses/:/progress": "progress",
  },
  POST: {
    "channels/:/threads": "post", "threads/:/replies": "reply", reactions: "reaction",
    "channels/:/mark_read": "mark", "lessons/:/progress": "done",
  },
} as const;

function readRequest(path: string, target: string, search: string): MemberRead | null {
  const route = paths.GET[path as keyof typeof paths.GET];
  if (!Object.prototype.hasOwnProperty.call(paths.GET, path)) return null;
  const params = new URLSearchParams(search);
  const page = !["thread", "course", "lesson"].includes(route);
  let invalid = false;
  params.forEach((_, key) => {
    if (!page || params.getAll(key).length !== 1 ||
        !(key === "cursor" || key === "limit" || (route === "channels" && key === "section"))) invalid = true;
  });
  const raw = params.get("limit") ?? "20";
  const section = params.get("section") ?? "shared";
  if (invalid || !/^[1-9]\d?$/.test(raw) || Number(raw) > 50 || (section !== "shared" && section !== "private")) return null;
  return { route, target, section, limit: Number(raw), cursor: params.get("cursor") };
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
    case "post":
    case "reply": {
      if (!only("text") || typeof body.text !== "string") return null;
      const text = body.text.replace(/\r\n?/g, "\n").trim();
      if (!text || text.length > MAX_INTERACTION_TEXT_CHARS || textContainsEverybodyMentionToken(text) ||
          /(?:^|[^\p{L}\p{N}_])@[^\s]|<\/?[a-z!][^>]*>|!\[[^\]]*\]\(|\u0000/iu.test(text)) return null;
      return { route, target, text };
    }
    case "reaction": {
      const { target_type: type, target_id: id, emoji, on } = body;
      if (!only("target_type", "target_id", "emoji", "on") || (type !== "root" && type !== "reply") ||
          typeof id !== "string" || !id || typeof on !== "boolean" ||
          typeof emoji !== "string" || emoji.length > 32 || !emojiPattern.test(emoji)) return null;
      return { route, target: id, type, emoji, on };
    }
    case "mark": {
      const through = body.through_at_ms;
      if (!only("through_at_ms") || (through !== undefined &&
          (typeof through !== "number" || !Number.isSafeInteger(through) || through < 0))) return null;
      return { route, target, through: through ?? null };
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
