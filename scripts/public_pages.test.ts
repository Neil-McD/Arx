// Polynet's public pages (/ai, /privacy, /terms) are whole HTML files that
// read without JavaScript, and every host routes each address to its file.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  OPERATOR_NAME,
  PUBLIC_PAGES,
  SUPPORT_EMAIL,
  publicPageForPath,
  renderPublicPage,
} from "../apps/web/publicPages";
import { PRIVACY_AI_DATA_POLICY_DOCUMENT, TERMS_OF_SERVICE_DOCUMENT } from "../shared/legalDocuments";
import { handleEdgeRequest } from "../workers/polynet-edge/src/index";
import type { EdgeEnv } from "../workers/polynet-edge/src/env";

const repoRoot = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(repoRoot, path), "utf8");
const page = (path: string) => {
  const found = PUBLIC_PAGES.find((entry) => entry.path === path)!;
  return renderPublicPage(found, read(found.sourcePath));
};

describe("public pages", () => {
  it("are complete pages with no app script", () => {
    for (const entry of PUBLIC_PAGES) {
      const html = renderPublicPage(entry, read(entry.sourcePath));
      expect(html).toMatch(/^<!doctype html>/);
      expect(html).not.toMatch(/<script/i);
      expect(html).toContain(`<link rel="canonical" href="https://www.polynet.ai${entry.path}">`);
      expect(html).toContain(`mailto:${SUPPORT_EMAIL}`);
      expect(html).toContain(`Polynet is operated by ${OPERATOR_NAME}.`);
      expect(html).not.toMatch(/^---$/m);
    }
  });

  it("show the current legal documents", () => {
    expect(PUBLIC_PAGES.find((entry) => entry.path === "/privacy")!.sourcePath).toBe(PRIVACY_AI_DATA_POLICY_DOCUMENT.sourcePath);
    expect(PUBLIC_PAGES.find((entry) => entry.path === "/terms")!.sourcePath).toBe(TERMS_OF_SERVICE_DOCUMENT.sourcePath);
    expect(page("/privacy")).toContain("<h1>Polynet Privacy &amp; AI Data Policy");
    expect(page("/terms")).toContain("<h1>Polynet Terms of Service");
  });

  it("the AI page gives the address, setup, the yes list and how to disconnect", () => {
    const html = page("/ai");
    expect(html).toContain("https://www.polynet.ai/runtime/mcp");
    expect(html).toContain("claude mcp add --transport http polynet https://www.polynet.ai/runtime/mcp");
    expect(html).toContain("codex mcp add polynet --url https://www.polynet.ai/runtime/mcp");
    for (const heading of ["Connect it", "What it can see", "What it can do", "What waits for your yes", "Disconnect", "Privacy and help"]) {
      expect(html).toContain(`<h2>${heading}</h2>`);
    }
    expect(html).toContain('href="/privacy"');
  });

  it("the dev server finds a page by its address, phone twin and trailing slash", () => {
    expect(publicPageForPath("/privacy")?.fileName).toBe("privacy.html");
    expect(publicPageForPath("/privacy/")?.fileName).toBe("privacy.html");
    expect(publicPageForPath("/m/terms")?.fileName).toBe("terms.html");
    expect(publicPageForPath("/ai?from=claude")?.fileName).toBe("ai.html");
    expect(publicPageForPath("/aim")).toBeNull();
    expect(publicPageForPath("/")).toBeNull();
  });

  it("the Cloudflare edge worker routes each address to its static HTML file before the SPA fallback", async () => {
    const requestedAssets: string[] = [];
    const env: EdgeEnv = {
      ASSETS: {
        fetch: async (input: RequestInfo | URL) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          requestedAssets.push(url.pathname);
          if (url.pathname === "/index.html") {
            return new Response("<html><body>spa</body></html>", { status: 200 });
          }
          if (PUBLIC_PAGES.some((entry) => `/${entry.fileName}` === url.pathname)) {
            return new Response(`<html><body>${url.pathname}</body></html>`, { status: 200 });
          }
          return new Response("Not found", { status: 404 });
        },
      },
    };
    for (const entry of PUBLIC_PAGES) {
      for (const address of [entry.path, `${entry.path}/`, `/m${entry.path}`]) {
        const res = await handleEdgeRequest(new Request(`https://www.polynet.ai${address}`), env);
        expect(res.status, address).toBe(200);
        expect(await res.text(), address).toContain(`/${entry.fileName}`);
      }
    }
    const aimRes = await handleEdgeRequest(new Request("https://www.polynet.ai/aim"), env);
    expect(aimRes.status).toBe(200);
    expect(await aimRes.text()).toContain("spa");
    expect(requestedAssets).not.toContain("/aim.html");
  });

  it("security.txt names the support address and private GitHub reporting", () => {
    expect(existsSync(resolve(repoRoot, "apps/web/public/.well-known/security.txt"))).toBe(true);
    const text = read("apps/web/public/.well-known/security.txt");
    expect(text).toContain(`Contact: mailto:${SUPPORT_EMAIL}`);
    expect(text).toContain("security/advisories/new");
  });
});

describe("OpenAI domain proof", () => {
  it("serves exactly the token, as plain text, from the Cloudflare edge worker", async () => {
    const token = read("apps/web/public/.well-known/openai-apps-challenge");
    expect(token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    const env: EdgeEnv = {
      ASSETS: {
        fetch: async (input: RequestInfo | URL) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          if (url.pathname === "/.well-known/openai-apps-challenge") {
            return new Response(token, { status: 200 });
          }
          return new Response("Not found", { status: 404 });
        },
      },
    };
    const res = await handleEdgeRequest(
      new Request("https://www.polynet.ai/.well-known/openai-apps-challenge"),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toBe(token);
  });
});
