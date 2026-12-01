// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProxyHeaders, proxyConvexRuntimeRequest } from "../workers/polynet-edge/src/mcpProxy";
import type { EdgeEnv } from "../workers/polynet-edge/src/env";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const baseEnv: EdgeEnv = {
  VITE_CONVEX_SITE_URL: "https://example.convex.site",
  VITE_CONVEX_PUBLIC_KEY: "convex-public-key",
};

describe("MCP proxy request headers (Cloudflare Worker)", () => {
  it("forwards only MCP application headers and reconstructs proxy headers", () => {
    const req = new Request("https://www.polynet.ai/runtime/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "access-control-request-headers": "authorization, mcp-protocol-version",
        "access-control-request-method": "POST",
        authorization: "Bearer member-token",
        connection: "keep-alive, x-remove-me",
        "content-length": "123",
        "content-type": "application/json",
        cookie: "session=private",
        expect: "100-continue",
        "keep-alive": "timeout=5",
        "last-event-id": "event-7",
        "mcp-protocol-version": "2025-11-25",
        "mcp-session-id": "session-4",
        origin: "https://client.example",
        te: "trailers",
        trailer: "x-checksum",
        "transfer-encoding": "chunked",
        upgrade: "websocket",
        "x-forwarded-for": "203.0.113.1",
        "x-forwarded-proto": "https",
        "x-remove-me": "private",
      },
    });
    const headers = buildProxyHeaders(req, baseEnv, "request-123");

    expect(Object.fromEntries(headers.entries())).toEqual({
      accept: "application/json, text/event-stream",
      apikey: "convex-public-key",
      authorization: "Bearer member-token",
      "content-type": "application/json",
      "last-event-id": "event-7",
      "mcp-protocol-version": "2025-11-25",
      "mcp-session-id": "session-4",
      origin: "https://client.example",
      "x-arx-request-id": "request-123",
      "x-forwarded-host": "www.polynet.ai",
      "x-forwarded-proto": "https",
    });
  });

  it("honors Connection-nominated headers even when they are normally allowed", () => {
    const req = new Request("https://www.polynet.ai/runtime/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer member-token",
        connection: "authorization",
      },
    });
    const headers = buildProxyHeaders(req, {}, "request-connection-token");
    expect(headers.has("authorization")).toBe(false);
  });

  it("forwards CORS negotiation only for OPTIONS", () => {
    const requestHeaders = {
      "access-control-request-headers": "authorization, content-type, mcp-protocol-version",
      "access-control-request-method": "POST",
      connection: "keep-alive",
      expect: "100-continue",
      origin: "https://client.example",
      "transfer-encoding": "chunked",
    };
    const optionsHeaders = buildProxyHeaders(
      new Request("https://www.polynet.ai/runtime/mcp", { method: "OPTIONS", headers: requestHeaders }),
      {},
      "request-options",
    );
    const postHeaders = buildProxyHeaders(
      new Request("https://www.polynet.ai/runtime/mcp", { method: "POST", headers: requestHeaders }),
      {},
      "request-post",
    );

    expect(optionsHeaders.get("access-control-request-method")).toBe("POST");
    expect(optionsHeaders.get("access-control-request-headers")).toBe(
      "authorization, content-type, mcp-protocol-version",
    );
    expect(optionsHeaders.get("origin")).toBe("https://client.example");
    expect(optionsHeaders.get("transfer-encoding")).toBeNull();
    expect(optionsHeaders.get("expect")).toBeNull();
    expect(postHeaders.get("access-control-request-method")).toBeNull();
    expect(postHeaders.get("access-control-request-headers")).toBeNull();
  });
});

describe("MCP proxy behavior (Cloudflare Worker)", () => {
  it("preserves the body and upstream OAuth response without forwarding framing", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" });
    let forwarded: { url: string; init: RequestInit } | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        forwarded = { url, init };
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate":
              'Bearer resource_metadata="https://www.polynet.ai/.well-known/oauth-protected-resource"',
          },
        });
      }),
    );

    const response = await proxyConvexRuntimeRequest(
      new Request("https://www.polynet.ai/runtime/mcp", {
        method: "POST",
        body,
        headers: {
          accept: "application/json, text/event-stream",
          authorization: "Bearer member-token",
          "content-type": "application/json",
          expect: "100-continue",
          "mcp-protocol-version": "2025-11-25",
          "transfer-encoding": "chunked",
        },
      }),
      "/runtime/mcp",
      baseEnv,
    );

    expect(forwarded?.url).toBe("https://example.convex.site/runtime/mcp");
    expect(new TextDecoder().decode(forwarded?.init.body as ArrayBuffer)).toBe(body);
    const fwdHeaders = forwarded?.init.headers as Headers;
    expect(fwdHeaders.get("transfer-encoding")).toBeNull();
    expect(fwdHeaders.get("expect")).toBeNull();
    expect(fwdHeaders.get("content-length")).toBeNull();
    expect(fwdHeaders.get("authorization")).toBe("Bearer member-token");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toMatch(/^Bearer /);
    expect(response.headers.get("x-arx-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it("returns a correlated sanitized 502 without logging credentials or content", async () => {
    const fetchError = new TypeError("fetch failed") as TypeError & { cause?: unknown };
    fetchError.cause = { code: "UND_ERR_INVALID_ARG" };
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(fetchError)));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await proxyConvexRuntimeRequest(
      new Request("https://www.polynet.ai/runtime/mcp", {
        method: "POST",
        body: JSON.stringify({ text: "private channel message" }),
        headers: {
          authorization: "Bearer private-token",
          expect: "100-continue",
          "transfer-encoding": "chunked",
        },
      }),
      "/runtime/mcp",
      baseEnv,
    );

    expect(response.status).toBe(502);
    const payload = (await response.json()) as Record<string, unknown>;
    expect(payload).toMatchObject({
      error: "mcp_runtime_proxy_failed",
      error_description: "MCP runtime proxy request failed.",
    });
    expect(payload.request_id).toBe(response.headers.get("x-arx-request-id"));
    const logged = consoleError.mock.calls.flat().join(" ");
    expect(logged).toContain('"causeCode":"UND_ERR_INVALID_ARG"');
    expect(logged).toContain('"transferEncoding":true');
    expect(logged).toContain('"expect":true');
    expect(logged).not.toContain("private-token");
    expect(logged).not.toContain("private channel message");
  });

  it("preserves an upstream CORS preflight response", async () => {
    let forwarded: { url: string; init: RequestInit } | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        forwarded = { url, init };
        return new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
            "access-control-allow-methods": "POST, OPTIONS",
            "access-control-allow-origin": "https://client.example",
          },
        });
      }),
    );

    const response = await proxyConvexRuntimeRequest(
      new Request("https://www.polynet.ai/runtime/mcp", {
        method: "OPTIONS",
        headers: {
          "access-control-request-headers": "authorization, content-type, mcp-protocol-version",
          "access-control-request-method": "POST",
          origin: "https://client.example",
          "transfer-encoding": "chunked",
        },
      }),
      "/runtime/mcp",
      baseEnv,
    );

    expect(forwarded?.url).toBe("https://example.convex.site/runtime/mcp");
    expect(forwarded?.init.method).toBe("OPTIONS");
    const fwdHeaders = forwarded?.init.headers as Headers;
    expect(fwdHeaders.get("access-control-request-method")).toBe("POST");
    expect(fwdHeaders.get("access-control-request-headers")).toBe(
      "authorization, content-type, mcp-protocol-version",
    );
    expect(fwdHeaders.get("transfer-encoding")).toBeNull();
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-headers")).toBe(
      "authorization, content-type, mcp-protocol-version",
    );
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });
});
