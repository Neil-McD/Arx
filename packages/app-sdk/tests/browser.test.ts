import { describe, expect, test, vi } from "vitest";
import { connect, createMockBrowserClient } from "../src/browser.js";

const TEST_MEMBER_TOKEN = `pmem_${"c".repeat(64)}`;

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function makeFakeBrowser(initialHref: string) {
  let currentUrl = new URL(initialHref);
  const replaced: string[] = [];
  let assignedUrl: string | null = null;
  const location = {
    get href() {
      return currentUrl.href;
    },
    get origin() {
      return currentUrl.origin;
    },
    get pathname() {
      return currentUrl.pathname;
    },
    get search() {
      return currentUrl.search;
    },
    get hash() {
      return currentUrl.hash;
    },
    assign(next: string) {
      assignedUrl = next;
    },
  } as unknown as Location;
  const history = {
    replaceState(_state: unknown, _title: string, url?: string | URL | null) {
      if (typeof url === "string") {
        replaced.push(url);
        currentUrl = new URL(url, currentUrl.origin);
      }
    },
  } as unknown as History;
  return {
    location,
    history,
    replaced,
    getAssignedUrl: () => assignedUrl,
    setUrl(next: string) {
      currentUrl = new URL(next);
    },
  };
}

describe("@polynet/app-sdk/browser (public PKCE, ready(), continuation & fetch-SSE)", () => {
  test("defaults to https://www.polynet.ai, preserves query+hash and continuation across sign-in, persists tab session across instances, and clears on 403 member_access_denied", async () => {
    const storage = createMemoryStorage();
    const browser = makeFakeBrowser("https://eoncity.io/promenade?view=sky#waterfront");
    let accessAllowed = true;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : null;

      if (url === "https://www.polynet.ai/apps/v1/public/config?community=eon-city") {
        return Response.json({
          client_id: "app_public_eon",
          community: { slug: "eon-city", name: "Eon City" },
          web_origin: "https://www.polynet.ai",
          scopes: ["member:read", "member:write", "guide:chat"],
          admission: {
            entry: "open",
            selling: false,
            plans: [],
            join_url: "https://www.polynet.ai/c/eon-city",
          },
        });
      }
      if (url === "https://www.polynet.ai/apps/v1/oauth/token") {
        expect(headers.get("authorization")).toBeNull();
        expect(body.client_id).toBe("app_public_eon");
        return Response.json({
          user: { id: "pusr_1", name: "Ada", avatar_url: null },
          access: { allowed: true, tier: { key: "member", name: "Member" }, grants: ["community"] },
          member_token: TEST_MEMBER_TOKEN,
          token_type: "PolynetMember",
          expires_in: 14400,
          scope: "member:read member:write guide:chat",
        });
      }
      if (url === "https://www.polynet.ai/apps/v1/member/me") {
        expect(headers.get("authorization")).toBe(`Bearer ${TEST_MEMBER_TOKEN}`);
        if (!accessAllowed) {
          return Response.json(
            { error: { code: "member_access_denied", message: "Community access is unavailable." } },
            { status: 403 },
          );
        }
        return Response.json({
          user: { id: "pusr_1", name: "Ada", avatar_url: null },
          community: { slug: "eon-city", name: "Eon City" },
          access: { allowed: true, tier: { key: "member", name: "Member" }, grants: ["community"] },
          scopes: ["member:read", "member:write", "guide:chat"],
          guide: { available: true, name: "Eon" },
        });
      }
      if (url.includes("/apps/v1/member/channels")) {
        if (!accessAllowed) {
          return Response.json(
            { error: { code: "member_access_denied", message: "Community access is unavailable." } },
            { status: 403 },
          );
        }
        return Response.json({
          items: [
            {
              id: "ch_1",
              slug: "general",
              name: "General",
              description: null,
              section: "shared",
              pod_slug: null,
              can_post: true,
              pinned_root_id: "root_welcome",
              unread: true,
              latest_activity_at_ms: 123,
            },
          ],
          next_cursor: null,
          has_more: false,
        });
      }
      if (url === "https://www.polynet.ai/apps/v1/oauth/revoke") {
        return Response.json({});
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const city = connect({
      community: "eon-city",
      fetch: fetchMock as unknown as typeof fetch,
      storage,
      location: browser.location,
      history: browser.history,
    });
    expect(city.apiOrigin).toBe("https://www.polynet.ai");

    // 1. Initial load before sign-in -> guest with canonical admission config.
    const guestState = await city.ready();
    expect(guestState.status).toBe("guest");
    if (guestState.status === "guest") {
      expect(guestState.config.admission.entry).toBe("open");
    }

    // 2. Sign in with explicit continuation payload; default returnTo preserves ?view=sky#waterfront.
    const authorizeUrl = await city.signIn({
      continuation: { kind: "intro_draft", text: "Hello from the Marina" },
    });
    expect(browser.getAssignedUrl()).toBe(authorizeUrl.toString());
    const stateParam = authorizeUrl.searchParams.get("state")!;

    // 3. OAuth callback restores query+hash, delivers one-use continuation, and validates via live /me.
    browser.setUrl(
      `https://eoncity.io/promenade?code=pcode_${"d".repeat(48)}&state=${encodeURIComponent(stateParam)}`,
    );
    const memberState = await city.ready();
    expect(memberState.status).toBe("member");
    if (memberState.status === "member") {
      expect(memberState.fromCallback).toBe(true);
      expect(memberState.returnTo).toBe("/promenade?view=sky#waterfront");
      expect(memberState.continuation).toEqual({ kind: "intro_draft", text: "Hello from the Marina" });
      expect(memberState.me.guide.available).toBe(true);
    }
    expect(browser.replaced.at(-1)).toBe("/promenade?view=sky#waterfront");

    // 4. A sibling client instance in the same tab restores the persisted session and revalidates live.
    const sibling = connect({
      community: "eon-city",
      fetch: fetchMock as unknown as typeof fetch,
      storage,
      location: browser.location,
      history: browser.history,
    });
    expect(sibling.isSignedIn()).toBe(true);
    const restored = await sibling.ready();
    expect(restored.status).toBe("member");
    if (restored.status === "member") {
      expect(restored.fromCallback).toBe(false);
      expect(restored.continuation).toBeNull();
    }

    // 5. 403 member_access_denied immediately clears session and notifies auth/expiry listeners.
    const authEvents: Array<boolean> = [];
    let expiredCalls = 0;
    sibling.onAuthChange((session) => authEvents.push(session !== null));
    sibling.onSessionExpired(() => {
      expiredCalls += 1;
    });
    accessAllowed = false;
    await expect(sibling.channels.list()).rejects.toMatchObject({
      status: 403,
      code: "member_access_denied",
    });
    expect(sibling.isSignedIn()).toBe(false);
    expect(authEvents).toEqual([false]);
    expect(expiredCalls).toBe(1);
  });

  test("ready() returns unconfigured on 404 discovery and denied on access_denied callback", async () => {
    const storage = createMemoryStorage();
    const browser = makeFakeBrowser("http://127.0.0.1:5173/");
    const unconfiguredClient = connect({
      community: "eon-city",
      fetch: vi.fn(async () =>
        Response.json({ error: { code: "resource_not_found", message: "Not found." } }, { status: 404 }),
      ) as unknown as typeof fetch,
      storage,
      location: browser.location,
      history: browser.history,
    });
    expect((await unconfiguredClient.ready()).status).toBe("unconfigured");

    browser.setUrl("https://eoncity.io/?error=access_denied");
    const deniedClient = connect({
      community: "eon-city",
      fetch: vi.fn(async () =>
        Response.json({
          client_id: "app_public_eon",
          community: { slug: "eon-city", name: "Eon City" },
          web_origin: "https://www.polynet.ai",
          scopes: ["member:read"],
          admission: { entry: "approval", selling: false, plans: [], join_url: "https://www.polynet.ai/c/eon-city" },
        }),
      ) as unknown as typeof fetch,
      storage,
      location: browser.location,
      history: browser.history,
    });
    expect((await deniedClient.ready()).status).toBe("denied");
  });

  test("guide.streamTurn streams fetch-SSE deltas with Last-Event-ID reconnect and falls back to polling on 404", async () => {
    const storage = createMemoryStorage();
    storage.setItem(
      "polynet.member.session.v1:https://www.polynet.ai:eon-city",
      JSON.stringify({
        token: TEST_MEMBER_TOKEN,
        clientId: "app_public_eon",
        session: {
          user: { id: "pusr_1", name: "Ada", avatar_url: null },
          access: { allowed: true, tier: null, grants: ["community"] },
          scopes: ["member:read", "guide:chat"],
          expiresAt: Date.now() + 60_000,
        },
      }),
    );

    let sseAttempts = 0;
    const seenLastEventIds: Array<string | null> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      expect(url).not.toContain(TEST_MEMBER_TOKEN);
      expect(headers.get("authorization")).toBe(`Bearer ${TEST_MEMBER_TOKEN}`);

      if (url.endsWith("/guide/turns/gt_stream/events")) {
        sseAttempts += 1;
        seenLastEventIds.push(headers.get("last-event-id"));
        if (sseAttempts === 1) {
          // Drop cleanly after chunk 1 so SDK reconnects with Last-Event-ID: 1.
          return new Response(
            `id: 1\nevent: delta\ndata: {"turn_id":"gt_stream","delta":"Hello "}\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
          );
        }
        return new Response(
          `id: 2\nevent: delta\ndata: {"turn_id":"gt_stream","delta":"Eon"}\n\nid: 3\nevent: done\ndata: {"turn_id":"gt_stream"}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
        );
      }
      if (url.endsWith("/guide/turns/gt_stream")) {
        return Response.json({
          id: "gt_stream",
          status: "completed",
          message: { id: "m_1", role: "assistant", text: "Hello Eon", created_at: "2026-12-14T00:00:00Z" },
          approval_id: null,
          error: null,
          poll_after_ms: null,
        });
      }
      if (url.endsWith("/guide/turns/gt_fallback/events")) {
        return Response.json({ error: { code: "resource_not_found", message: "Not found." } }, { status: 404 });
      }
      if (url.endsWith("/guide/turns/gt_fallback")) {
        return Response.json({
          id: "gt_fallback",
          status: "completed",
          message: { id: "m_2", role: "assistant", text: "Polled fallback", created_at: "2026-12-14T00:00:00Z" },
          approval_id: null,
          error: null,
          poll_after_ms: null,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const city = connect({
      community: "eon-city",
      fetch: fetchMock as unknown as typeof fetch,
      storage,
    });

    const deltas: string[] = [];
    let finalFull = "";
    const streamed = await city.guide.streamTurn("gt_stream", {
      onDelta: (delta, full) => {
        deltas.push(delta);
        finalFull = full;
      },
    });
    expect(seenLastEventIds).toEqual([null, "1"]);
    expect(deltas).toEqual(["Hello ", "Eon"]);
    expect(finalFull).toBe("Hello Eon");
    expect(streamed.status).toBe("completed");
    expect(streamed.message?.text).toBe("Hello Eon");

    // 404 on SSE endpoint transparently falls back to waitForTurn polling.
    const fallback = await city.guide.streamTurn("gt_fallback", { pollIntervalsMs: [10] });
    expect(fallback.message?.text).toBe("Polled fallback");
  });

  test("createMockBrowserClient supports deterministic local previews and tests", async () => {
    const mock = createMockBrowserClient({ community: "eon-city", guideReply: "Welcome to Eon City." });
    const state = await mock.ready();
    expect(state.status).toBe("member");
    const channels = await mock.channels.list();
    expect(channels.items[0]?.slug).toBe("general");
    const changes = await mock.changes.list();
    expect(changes).toMatchObject({ items: [], has_more: false, reset_required: false });
    const turn = await mock.guide.sendTurn({ text: "Hello", surface_context: { location: "promenade" } });
    const deltas: string[] = [];
    const done = await mock.guide.streamTurn(turn.id, { onDelta: (d) => deltas.push(d) });
    expect(deltas).toEqual(["Welcome to Eon City."]);
    expect(done.message?.text).toBe("Welcome to Eon City.");
  });
});
