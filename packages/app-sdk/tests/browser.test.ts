import { describe, expect, test, vi } from "vitest";
import { connect } from "../src/browser.ts";

const TEST_MEMBER_TOKEN = `pmem_${"d".repeat(64)}`;

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

describe("@polynet/app-sdk/browser", () => {
  test("zero-secret public PKCE connect -> signIn -> handleCallback -> memory-only API calls -> signOut", async () => {
    const storage = createMemoryStorage();
    const replacedUrls: string[] = [];
    let currentHref = "https://eoncity.io/explore#passport";
    const fakeLocation = {
      get href() {
        return currentHref;
      },
      get origin() {
        return new URL(currentHref).origin;
      },
      get pathname() {
        return new URL(currentHref).pathname;
      },
      get search() {
        return new URL(currentHref).search;
      },
      get hash() {
        return new URL(currentHref).hash;
      },
      assign: vi.fn(),
    } as unknown as Location;
    const fakeHistory = {
      replaceState: (_s: unknown, _t: string, url?: string | URL | null) => {
        if (url) replacedUrls.push(String(url));
      },
    } as unknown as History;

    const calls: Array<{ url: string; method: string; auth: string | null; creds: RequestCredentials | undefined; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        creds: init?.credentials,
        body,
      });
      if (url.includes("/apps/v1/public/config?community=eon-city")) {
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
      if (url.endsWith("/apps/v1/oauth/token")) {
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
      if (url.includes("/apps/v1/member/channels")) {
        expect(headers.get("authorization")).toBe(`Bearer ${TEST_MEMBER_TOKEN}`);
        expect(init?.credentials).toBe("omit");
        return Response.json({ items: [{ slug: "general", name: "General", unread: true }], next_cursor: null, has_more: false });
      }
      if (url.endsWith("/apps/v1/oauth/revoke")) {
        expect(body).toEqual({ client_id: "app_public_eon", token: TEST_MEMBER_TOKEN });
        return Response.json({});
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const city = connect({
      community: "eon-city",
      apiOrigin: "https://wry-hawk-715.convex.site",
      fetch: fetchMock as unknown as typeof fetch,
      storage,
      location: fakeLocation,
      history: fakeHistory,
    });

    // 1. signIn discovers public config and builds PKCE S256 authorize URL
    const authorizeUrl = await city.signIn({ returnTo: "/explore#passport" });
    expect(authorizeUrl.origin).toBe("https://www.polynet.ai");
    expect(authorizeUrl.searchParams.get("client_id")).toBe("app_public_eon");
    expect(authorizeUrl.searchParams.get("scope")).toBe("member:read member:write guide:chat");
    const state = authorizeUrl.searchParams.get("state")!;

    // 2. handleCallback exchanges PKCE code with zero app_secret, stores token ONLY in memory, scrubs URL
    currentHref = `https://eoncity.io/explore?code=pcode_${"1".repeat(48)}&state=${encodeURIComponent(state)}`;
    const cb = await city.handleCallback();
    expect(cb.status).toBe("signed_in");
    expect(city.isSignedIn()).toBe(true);
    expect(storage.length).toBe(0); // Never persists pmem_ token to storage!
    expect(replacedUrls).toEqual(["/explore#passport"]);

    // 3. Direct browser Member API call uses Authorization: Bearer pmem_... with credentials: omit
    const channels = await city.channels.list();
    expect(channels.items[0]?.slug).toBe("general");

    // 4. signOut calls public revoke with { client_id, token } and clears memory
    await city.signOut();
    expect(city.isSignedIn()).toBe(false);
    expect(calls.every((c) => c.creds === "omit")).toBe(true);
  });
});
