import { describe, expect, test, vi } from "vitest";
import { connect, createMockBrowserClient, memberEntryLabel } from "../src/browser.js";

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

    // 4. A sibling client instance in the same tab restores the persisted session only after live /me revalidation.
    const sibling = connect({
      community: "eon-city",
      fetch: fetchMock as unknown as typeof fetch,
      storage,
      location: browser.location,
      history: browser.history,
    });
    // Never exposes unvalidated storage session before ready() verifies live /me.
    expect(sibling.isSignedIn()).toBe(false);
    expect(sibling.getSession()).toBeNull();
    const restored = await sibling.ready();
    expect(restored.status).toBe("member");
    expect(sibling.isSignedIn()).toBe(true);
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

      if (url === "https://www.polynet.ai/apps/v1/public/config?community=eon-city") {
        return Response.json({
          client_id: "app_public_eon",
          community: { slug: "eon-city", name: "Eon City" },
          web_origin: "https://www.polynet.ai",
          scopes: ["member:read", "guide:chat"],
          admission: { entry: "open", selling: false, plans: [], join_url: "https://www.polynet.ai/c/eon-city" },
        });
      }
      expect(headers.get("authorization")).toBe(`Bearer ${TEST_MEMBER_TOKEN}`);
      if (url === "https://www.polynet.ai/apps/v1/member/me") {
        return Response.json({
          user: { id: "pusr_1", name: "Ada", avatar_url: null },
          community: { slug: "eon-city", name: "Eon City" },
          access: { allowed: true, tier: null, grants: ["community"] },
          scopes: ["member:read", "guide:chat"],
          guide: { available: true, name: "Eon" },
        });
      }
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
    expect((await city.ready()).status).toBe("member");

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
    // Unsupported mock routes fail explicitly with 404 instead of silently returning empty pages.
    await expect(mock.threads.list("general")).rejects.toMatchObject({
      status: 404,
      code: "mock_route_unsupported",
    });
  });

  test("streamTurn checkpoints Last-Event-ID across broken streams, deduplicates replayed IDs, enforces shared timeoutMs, and rethrows callback errors", async () => {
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

    const seenLastEventIds: Array<string | null> = [];
    let brokenAttempts = 0;
    const encoder = new TextEncoder();

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.includes("/apps/v1/public/config")) {
        return Response.json({
          client_id: "app_public_eon",
          community: { slug: "eon-city", name: "Eon City" },
          web_origin: "https://www.polynet.ai",
          scopes: ["member:read", "guide:chat"],
          admission: { entry: "open", selling: false, plans: [], join_url: "https://www.polynet.ai/c/eon-city" },
        });
      }
      if (url.endsWith("/apps/v1/member/me")) {
        return Response.json({
          user: { id: "pusr_1", name: "Ada", avatar_url: null },
          community: { slug: "eon-city", name: "Eon City" },
          access: { allowed: true, tier: null, grants: ["community"] },
          scopes: ["member:read", "guide:chat"],
          guide: { available: true, name: "Eon" },
        });
      }
      if (url.endsWith("/guide/turns/gt_broken/events")) {
        brokenAttempts += 1;
        seenLastEventIds.push(headers.get("last-event-id"));
        if (brokenAttempts === 1) {
          // Deliver id:1 + an unterminated frame on first pull, then fail the transport on second pull.
          let pulls = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              if (pulls === 1) {
                controller.enqueue(
                  encoder.encode(
                    `id: 1\nevent: delta\ndata: {"turn_id":"gt_broken","delta":"Hi"}\n\nid: 2\nevent: delta\ndata: {"turn_id":"gt_broken","delta":"TRUNC`,
                  ),
                );
              } else {
                controller.error(new TypeError("network reset"));
              }
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        // Even if server replays id:1 alongside id:2, SDK deduplicates id:1 -> renders "Hi!" not "HiHi!".
        return new Response(
          `id: 1\nevent: delta\ndata: {"turn_id":"gt_broken","delta":"Hi"}\n\nid: 2\nevent: delta\ndata: {"turn_id":"gt_broken","delta":"!"}\n\nid: 3\nevent: done\ndata: {"turn_id":"gt_broken"}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
        );
      }
      if (url.endsWith("/guide/turns/gt_broken")) {
        return Response.json({
          id: "gt_broken",
          status: "completed",
          message: { id: "m_b", role: "assistant", text: "Hi!", created_at: "2026-12-14T00:00:00Z" },
          approval_id: null,
          error: null,
          poll_after_ms: null,
        });
      }
      if (url.endsWith("/guide/turns/gt_hung/events")) {
        const stream = new ReadableStream<Uint8Array>({
          start() {
            // Never emits or closes; must be cancelled by shared timeoutMs deadline.
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }
      if (url.endsWith("/guide/turns/gt_cb_err/events")) {
        return new Response(
          `id: 1\nevent: delta\ndata: {"turn_id":"gt_cb_err","delta":"Boom"}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const city = connect({ community: "eon-city", fetch: fetchMock as unknown as typeof fetch, storage });
    expect((await city.ready()).status).toBe("member");

    // 1. Broken stream preserves Last-Event-ID: "1", discards unterminated frame, and deduplicates replayed id:1.
    let rendered = "";
    const result = await city.guide.streamTurn("gt_broken", {
      onDelta: (_d, full) => {
        rendered = full;
      },
    });
    expect(seenLastEventIds).toEqual([null, "1"]);
    expect(rendered).toBe("Hi!");
    expect(result.message?.text).toBe("Hi!");

    // 2. Hung SSE stream honors timeoutMs cleanly without needing an external AbortController.
    const started = Date.now();
    await expect(city.guide.streamTurn("gt_hung", { timeoutMs: 25 })).rejects.toMatchObject({
      status: 504,
      code: "guide_turn_timeout",
    });
    expect(Date.now() - started).toBeLessThan(1_000);

    // 3. Callback exception propagates directly without reconnect or poll fallback.
    await expect(
      city.guide.streamTurn("gt_cb_err", {
        onDelta: () => {
          throw new Error("ui_render_crash");
        },
      }),
    ).rejects.toThrow("ui_render_crash");
  });

  test("signOut() during pending OAuth exchange prevents login, 503 /me never leaks unvalidated session, blocked storage scrubs URL, and continuation checks UTF-8 bytes", async () => {
    const storage = createMemoryStorage();
    const browser = makeFakeBrowser("https://eoncity.io/");
    let resolveTokenExchange!: (res: Response) => void;
    const revokedTokens: string[] = [];
    let meStatus = 200;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/apps/v1/public/config")) {
        return Response.json({
          client_id: "app_public_eon",
          community: { slug: "eon-city", name: "Eon City" },
          web_origin: "https://www.polynet.ai",
          scopes: ["member:read", "member:write"],
          admission: { entry: "open", selling: false, plans: [], join_url: "https://www.polynet.ai/c/eon-city" },
        });
      }
      if (url.endsWith("/apps/v1/oauth/token")) {
        return new Promise<Response>((resolve) => {
          resolveTokenExchange = resolve;
        });
      }
      if (url.endsWith("/apps/v1/oauth/revoke")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.token) revokedTokens.push(body.token);
        return Response.json({});
      }
      if (url.endsWith("/apps/v1/member/me")) {
        if (meStatus === 403) {
          return Response.json(
            { error: { code: "member_access_denied", message: "Membership required." } },
            { status: 403 },
          );
        }
        if (meStatus !== 200) {
          return Response.json(
            { error: { code: "service_unavailable", message: "Temporarily unavailable." } },
            { status: meStatus },
          );
        }
        return Response.json({
          user: { id: "pusr_1", name: "Ada", avatar_url: null },
          community: { slug: "eon-city", name: "Eon City" },
          access: { allowed: true, tier: null, grants: ["community"] },
          scopes: ["member:read", "member:write"],
          guide: { available: true, name: "Eon" },
        });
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

    // 1. Continuation payload measures UTF-8 bytes (multi-byte emoji string > 32 KiB bytes with < 32768 chars).
    const multiBytePayload = { draft: "🌊".repeat(10_000) }; // 20,000 UTF-16 code units, 40,000+ UTF-8 bytes
    expect(JSON.stringify(multiBytePayload).length).toBeLessThanOrEqual(32 * 1024);
    await expect(city.signIn({ continuation: multiBytePayload })).rejects.toMatchObject({
      code: "payload_too_large",
    });

    // 2. signOut() while OAuth exchange is in flight prevents login and best-effort revokes minted token.
    const authUrl = await city.signIn();
    const state1 = authUrl.searchParams.get("state")!;
    browser.setUrl(`https://eoncity.io/?code=pcode_${"a".repeat(48)}&state=${encodeURIComponent(state1)}`);
    const authEvents: Array<boolean> = [];
    city.onAuthChange((s) => authEvents.push(s !== null));

    const pendingReady = city.ready();
    await vi.waitFor(() => expect(resolveTokenExchange).toBeDefined());
    await city.signOut();
    resolveTokenExchange(
      Response.json({
        user: { id: "pusr_1", name: "Ada", avatar_url: null },
        access: { allowed: true, tier: null, grants: ["community"] },
        member_token: TEST_MEMBER_TOKEN,
        expires_in: 14400,
        scope: "member:read member:write",
      }),
    );

    const raced = await pendingReady;
    expect(raced.status).toBe("guest");
    expect(city.isSignedIn()).toBe(false);
    expect(city.getSession()).toBeNull();
    expect(authEvents).toEqual([]);
    await vi.waitFor(() => expect(revokedTokens).toEqual([TEST_MEMBER_TOKEN]));

    // 3. 503 on /me during ready() after OAuth exchange never publishes unvalidated session.
    meStatus = 503;
    const authUrl2 = await city.signIn();
    const state2 = authUrl2.searchParams.get("state")!;
    browser.setUrl(`https://eoncity.io/?code=pcode_${"b".repeat(48)}&state=${encodeURIComponent(state2)}`);
    const pendingReady2 = city.ready();
    await vi.waitFor(() => expect(resolveTokenExchange).toBeDefined());
    resolveTokenExchange(
      Response.json({
        user: { id: "pusr_1", name: "Ada", avatar_url: null },
        access: { allowed: true, tier: null, grants: ["community"] },
        member_token: TEST_MEMBER_TOKEN,
        expires_in: 14400,
        scope: "member:read member:write",
      }),
    );
    const failedMe = await pendingReady2;
    expect(failedMe.status).toBe("error");
    expect(city.isSignedIn()).toBe(false);
    expect(city.getSession()).toBeNull();
    expect(authEvents).toEqual([]);

    // 3b. 403 member_access_denied on /me right after fresh OAuth callback surfaces typed error (not silent guest).
    meStatus = 403;
    const authUrl3 = await city.signIn();
    const state3 = authUrl3.searchParams.get("state")!;
    browser.setUrl(`https://eoncity.io/?code=pcode_${"c".repeat(48)}&state=${encodeURIComponent(state3)}`);
    const pendingReady3 = city.ready();
    await vi.waitFor(() => expect(resolveTokenExchange).toBeDefined());
    resolveTokenExchange(
      Response.json({
        user: { id: "pusr_1", name: "Ada", avatar_url: null },
        access: { allowed: false, tier: null, grants: [] },
        member_token: TEST_MEMBER_TOKEN,
        expires_in: 14400,
        scope: "member:read member:write",
      }),
    );
    const deniedMe = await pendingReady3;
    expect(deniedMe).toMatchObject({ status: "error", code: "member_access_denied" });
    expect(city.isSignedIn()).toBe(false);
    expect(authEvents).toEqual([]);

    // 4. Blocked sessionStorage during callback still scrubs OAuth URL params and returns typed error.
    const throwingStorage = {
      get length() { return 0; },
      clear() { throw new Error("blocked"); },
      getItem() { throw new Error("blocked"); },
      key() { return null; },
      removeItem() { throw new Error("blocked"); },
      setItem() { throw new Error("blocked"); },
    } as unknown as Storage;
    const browserBlocked = makeFakeBrowser("https://eoncity.io/explore?view=sky&code=pcode_123&state=abc");
    const blockedClient = connect({
      community: "eon-city",
      fetch: fetchMock as unknown as typeof fetch,
      storage: throwingStorage,
      location: browserBlocked.location,
      history: browserBlocked.history,
    });
    const blockedRes = await blockedClient.ready();
    expect(blockedRes).toMatchObject({ status: "error", code: "storage_unavailable" });
    expect(browserBlocked.replaced.at(-1)).toBe("/explore?view=sky");
  });

  test("mock browser client exposes configured managed characters", async () => {
    const mock = createMockBrowserClient({
      community: "eon-city",
      characters: [
        {
          slug: "lyra",
          name: "Lyra",
          role: "Academy Archivist",
          bio: "Keeper of lessons.",
          avatar_url: null,
          location: "the_academy",
        },
      ],
    });
    const ready = await mock.ready();
    expect(ready.status).toBe("member");
    const chars = await mock.characters.list();
    expect(chars.items).toHaveLength(1);
    expect(chars.items[0]?.slug).toBe("lyra");
  });
});

test("member entry keeps a sign-in path when sales are paused or discovery is pending", () => {
  expect(memberEntryLabel()).toBe("Continue with Polynet");
  expect(memberEntryLabel({ entry: "open", selling: false })).toBe("Join or sign in");
  expect(memberEntryLabel({ entry: "approval", selling: false })).toBe("Request access or sign in");
  expect(memberEntryLabel({ entry: "paid", selling: true })).toBe("View plans or sign in");
  expect(memberEntryLabel({ entry: "paid", selling: false })).toBe("Continue with Polynet");
});

describe("founder-hosted offers", () => {
  const origin = "https://studio.example";
  const web = "https://www.polynet.ai";
  const monthly = { key: "member", billing_period: "monthly", checkout_url: web + "/c/studio?plan=member&period=monthly" };
  const yearly = { key: "member", billing_period: "annual", checkout_url: web + "/c/studio?plan=member&period=annual" };
  function setup() {
    const browser = makeFakeBrowser(origin + "/plans?ref=private#draft");
    const storage = createMemoryStorage();
    const config = {
      client_id: "app_" + "a".repeat(20), community: { slug: "studio", name: "Studio" },
      scopes: ["member:read"], web_origin: web, redirect_urls: [origin + "/"],
      admission: { entry: "paid", selling: true, plans: [{ ...monthly }] },
    };
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(config));
    const app = connect({ community: "studio", ...browser, storage, fetch });
    return { app, config, browser, storage, fetch };
  }

  test("an annual buyer chooses the period, sees the current offer first, and keeps their draft private", async () => {
    const { app, config, browser, storage, fetch } = setup();
    config.admission.plans.push(yearly);
    await expect(app.join({ plan: "member" })).rejects.toMatchObject({ code: "plan_unavailable" });
    expect(browser.getAssignedUrl()).toBeNull();
    expect(storage.length).toBe(0);
    const url = await app.join({ plan: "member", billingPeriod: "annual", continuation: { draft: "story" } });
    expect(fetch).toHaveBeenLastCalledWith(web + "/apps/v1/public/config?community=studio",
      expect.objectContaining({ credentials: "omit", cache: "no-store" }));
    expect(url.pathname + url.search).toBe("/c/studio?plan=member&period=annual&app=" + config.client_id);
    expect(browser.getAssignedUrl()).toBe(url.href);
    expect(url.href).not.toMatch(/draft|private|story|code_verifier|returnTo|psk_/);
    const params = new URLSearchParams(url.hash.split("?")[1]);
    expect(params.get("redirect_uri")).toBe(origin + "/");
    expect(params.get("scope")).toBe("member:read");
    expect(JSON.parse(storage.getItem("polynet.pkce.tx.v1:studio")!)).toMatchObject({
      state: params.get("state"), clientId: config.client_id, returnTo: "/plans?ref=private#draft", continuation: { draft: "story" },
    });
  });

  test("only campaign parameters and DE UUIDs cross to PolyNet, outside the consent fragment", async () => {
    const { app, browser } = setup();
    const cid = "123e4567-e89b-42d3-a456-426614174000";
    const tags = { utm_source: "youtube", utm_medium: "video", utm_campaign: "My launch", utm_content: "clip-1",
      de_aid: cid, de_cid: cid };
    browser.setUrl(origin + "/start?" + new URLSearchParams({ ...tags, ref: "private", email: "person@example.org",
      checkout: "canceled", app: "other", plan: "pro", period: "annual", state: "site", redirect_uri: "https://other.example" }));
    const url = await app.join({ plan: "member" });
    expect(Object.fromEntries(url.searchParams)).toEqual({ ...tags, plan: "member", period: "monthly", app: "app_" + "a".repeat(20) });
    expect(url.hash).not.toMatch(/youtube|utm_|de_cid/);
    expect((await app.signIn()).searchParams.get("de_cid")).toBe(cid);
  });

  test("malformed, duplicate, overlong or disabled campaign data stays private", async () => {
    const { app, browser, storage, fetch } = setup();
    browser.setUrl(origin + "/?de_aid=invalid&de_cid=x&utm_source=a&utm_source=b&utm_medium=me%40test.org&utm_content=%0Aone%0Atwo&utm_campaign=" + "a".repeat(81));
    const expected = ["plan", "period", "app"];
    expect([...(await app.join({ plan: "member" })).searchParams.keys()]).toEqual(expected);
    browser.setUrl(origin + "/?utm_source=youtube");
    const disabled = connect({ community: "studio", ...browser, storage, fetch, forwardCampaign: false });
    expect([...(await disabled.join({ plan: "member" })).searchParams.keys()]).toEqual(expected);
  });

  test.each(["closed", "delisted", "external", "bad link", "wrong period"])("refresh before navigation catches %s", async (change) => {
    const { app, config, browser, storage, fetch } = setup();
    expect((await app.ready()).status).toBe("guest");
    if (change === "closed") config.admission.selling = false;
    if (change === "delisted") config.admission.plans = [];
    if (change === "external") config.admission.plans[0].checkout_url = "https://merchant.example/c/studio?plan=member&period=monthly";
    if (change === "bad link") config.admission.plans[0].checkout_url = "";
    if (change === "wrong period") config.admission.plans[0].checkout_url = yearly.checkout_url;
    await expect(app.join({ plan: "member" })).rejects.toMatchObject({
      code: change === "closed" || change === "delisted" ? "plan_unavailable" : "invalid_config",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(browser.getAssignedUrl()).toBeNull();
    expect(storage.length).toBe(0);
  });

  test("a server-confirmed rename keeps the same community and uses its current checkout URL", async () => {
    const { app, config, browser } = setup();
    config.community.slug = "studio-renamed";
    config.admission.plans[0].checkout_url = monthly.checkout_url.replace("/studio?", "/studio-renamed?");
    await expect(app.join({ plan: "member" })).rejects.toMatchObject({ code: "invalid_config" });
    expect(browser.getAssignedUrl()).toBeNull();
    Object.assign(config, { requested_slug: "studio" });
    expect((await app.join({ plan: "member" })).pathname).toBe("/c/studio-renamed");
  });

  test("a unique callback works from a nested page, ambiguous and cross-origin callbacks stop before checkout", async () => {
    const { app, config, browser } = setup();
    config.redirect_urls = [origin + "/callback", origin + "/welcome"];
    await expect(app.join({ plan: "member" })).rejects.toMatchObject({ code: "invalid_redirect_uri" });
    config.redirect_urls = ["https://different.example/"];
    await expect(app.join({ plan: "member" })).rejects.toMatchObject({ code: "invalid_redirect_uri" });
    expect(browser.getAssignedUrl()).toBeNull();
    config.redirect_urls = [origin + "/callback"];
    const link = await app.join({ plan: "member" });
    expect(new URLSearchParams(link.hash.split("?")[1]).get("redirect_uri")).toBe(origin + "/callback");
  });

  test("unusable storage, insufficient scopes and off-site continuations do not send a buyer to pay", async () => {
    const { app, browser, storage } = setup();
    for (const returnTo of ["//other.example", "/\\other.example", "/a/..//other.example", "https://other.example/"]) {
      await expect(app.join({ plan: "member", returnTo })).rejects.toMatchObject({ code: "invalid_return_path" });
    }
    await expect(app.join({ plan: "member", scopes: [] })).rejects.toMatchObject({ code: "invalid_scope" });
    storage.setItem = () => {};
    await expect(app.join({ plan: "member" })).rejects.toMatchObject({ code: "storage_unavailable" });
    expect(browser.getAssignedUrl()).toBeNull();
  });
});
