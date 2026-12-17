import { ConvexError } from "convex/values";
import type { ConnectedMemberActor } from "./connectedAppMemberAccess";
import type { GuideRequest, MemberRead } from "./connectedAppMemberRequest";
import type { InteractionPosition } from "./communityChannelCore";

const utf8 = new TextEncoder();
function encode(value: Uint8Array) {
  return btoa(String.fromCharCode(...value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function decode(text: string) {
  const bytes = Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  if (encode(bytes) !== text) throw new ConvexError("invalid_cursor");
  return bytes;
}

// Positions contain only a channel continuation, a public item id or a
// timestamp/id pair. The caller never receives the signing key or user id.
export async function memberPage(actor: ConnectedMemberActor, request: MemberRead | Extract<GuideRequest, { cursor: unknown }>, secret: string) {
  const { route, target, section, cursor, limit } = request;
  const bytes = (position: string) => utf8.encode(JSON.stringify([
    "member:v1", actor.appId, actor.communityId, actor.userId, route, target, section,
    ...(route === "events" ? [request.from ?? null, request.to ?? null] : []),
    ...(route === "guide/thread" || route === "guide/approvals" ? [request.character ?? null] : []), position,
  ]));
  const key = await crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  let position: string | null = null;
  if (cursor !== null) {
    try {
      const parts = cursor.split(".");
      if (cursor.length > 8192 || parts.length !== 2 ||
          !await crypto.subtle.verify("HMAC", key, decode(parts[1]), bytes(parts[0]))) throw new Error();
      position = new TextDecoder().decode(decode(parts[0]));
    } catch { throw new ConvexError("invalid_cursor"); }
  }
  async function page<T>(items: T[], next: string | null) {
    let next_cursor = null;
    if (next !== null) {
      const payload = encode(utf8.encode(next));
      const mac = await crypto.subtle.sign("HMAC", key, bytes(payload));
      next_cursor = payload + "." + encode(new Uint8Array(mac));
    }
    return { items, next_cursor, has_more: next_cursor !== null };
  }
  return {
    page, position, limit,
    after: (route === "threads" || route === "replies") && position
      ? JSON.parse(position) as InteractionPosition : null,
    async messages<T extends { _id: string; createdAt: number }, U>(rows: T[], map: (item: T) => Promise<U>) {
      const last = rows[limit - 1];
      const next = rows.length > limit ? JSON.stringify({ at: last.createdAt, id: last._id }) : null;
      return page(await Promise.all(rows.slice(0, limit).map(map)), next);
    },
    async directory<T extends { _id: string }, U>(rows: T[], map: (item: T, index: number) => Promise<U>) {
      const start = position === null ? 0 : rows.findIndex(row => row._id === position) + 1;
      if (position !== null && !start) throw new ConvexError("invalid_cursor");
      const items = await Promise.all(rows.slice(start, start + limit).map((row, i) => map(row, start + i)));
      return page(items, start + limit < rows.length ? rows[start + limit - 1]._id : null);
    },
  };
}

export type MemberPage = Awaited<ReturnType<typeof memberPage>>;
