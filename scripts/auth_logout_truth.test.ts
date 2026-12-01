// Match the web hook's React installation to its renderer.
import React from "../apps/web/node_modules/react/index.js";
import { renderToStaticMarkup } from "../apps/web/node_modules/react-dom/server.node.js";
import { afterEach, expect, test, vi } from "vitest";
import { handleAuthLogout } from "../workers/polynet-edge/src/authRoutes";
import { sealAuthSession } from "../workers/polynet-edge/src/cookies";
import type { EdgeEnv } from "../workers/polynet-edge/src/env";
import { logoutAuthSessionRemote } from "../shared/authCore";
import { useWebAppAuthController } from "../apps/web/src/controllers/useWebAppAuthController";
import { SignOutItem, SIGN_OUT_FAILED } from "../apps/web/src/components/WebAccountMenu";

vi.mock("react", () => import("../apps/web/node_modules/react/index.js"));
vi.mock("../apps/web/src/lib/runtimeInstrumentation", () => ({ emitAgentRuntimeEvent: vi.fn(), formatRuntimeInstrumentationError: vi.fn() }));
vi.mock("../apps/web/src/instrument", () => ({ captureAppException: vi.fn() }));
vi.mock("../apps/web/src/posthogAnalytics", () => ({ captureProductAnalyticsEvent: vi.fn() }));
const ensure = vi.hoisted(() => vi.fn());
vi.mock("../apps/web/src/auth", async importOriginal => ({ ...await importOriginal<object>(), ensureAuthSessionForAuthenticatedSendResult: ensure }));
const message = "Sign out couldn't be confirmed. Try again.";
const fixture = { access_token: "synthetic-access", expires_at: Math.floor(Date.now()/1000)+300, user: { id: "fixture-user" } };
const edgeEnv: EdgeEnv = {
  VITE_CONVEX_SITE_URL: "https://synthetic.invalid",
  ARX_AUTH_BRIDGE_SECRET: "synthetic-secret",
};
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); ensure.mockReset(); });
function setup() {
  vi.stubEnv("VITE_CONVEX_SITE_URL", "https://synthetic.invalid");
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", "synthetic-secret");
  vi.stubGlobal("window", { location: { origin: "https://staging.test", href: "https://staging.test/settings/account" }, setTimeout, clearTimeout });
}
function encodeJwt(payload: Record<string, unknown>) {
  const b64 = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(payload)}.sig`;
}
async function makeLogoutRequest(overrides: { method?: string; url?: string; origin?: string | null; cookie?: string | null } = {}) {
  const nowMs = Date.now();
  const sealed = await sealAuthSession(
    {
      v: 2,
      at: encodeJwt({ sub: "fixture-user", sid: "session_synthetic_123", exp: Math.floor(nowMs / 1000) + 300 }),
      rt: "synthetic-refresh-token",
      exp: Math.floor(nowMs / 1000) + 300,
      u: { id: "fixture-user" },
      ca: nowMs,
      lu: nowMs,
    },
    edgeEnv,
  );
  const headers = new Headers();
  if (overrides.origin !== null) {
    headers.set("origin", overrides.origin ?? "https://localhost");
  }
  const url = overrides.url ?? "https://localhost/api/auth/logout";
  const cookieName = url.startsWith("https://") ? "__Secure-arx-auth-session" : "arx-auth-session";
  const cookie = overrides.cookie === undefined ? `${cookieName}=${sealed}` : overrides.cookie;
  if (cookie) headers.set("cookie", cookie);
  return new Request(url, {
    method: overrides.method ?? "POST",
    headers,
  });
}
function json(value: unknown, status=200) { return new Response(JSON.stringify(value), { status }); }

test.each(["503", "401", "bad-json", "false-success", "network"])("API retains retry cookie and reports unconfirmed %s", async failure => {
  setup();
  vi.stubGlobal("fetch", vi.fn(async () => { if(failure==="network") throw Error("synthetic failure"); return failure==="bad-json" ? new Response("invalid", { status:200 }) : json({ ok: failure!=="false-success" }, failure==="503"?503:failure==="401"?401:200); }));
  const res = await handleAuthLogout(await makeLogoutRequest(), edgeEnv);
  expect(res.status).toBe(503); expect(await res.json()).toMatchObject({ok:false,error:"logout_unconfirmed"});
  expect(res.headers.has("set-cookie")).toBe(false);
});

test("API clears the cookie only when the bridge reports a permanently invalid session", async () => {
  setup();
  vi.stubGlobal("fetch", vi.fn(async () => json({ ok:false, code:"auth_session_invalid", error:"auth_session_invalid" }, 401)));
  const res = await handleAuthLogout(await makeLogoutRequest(), edgeEnv);
  expect(res.status).toBe(200); expect(await res.json()).toEqual({ok:true});
  expect(String(res.headers.get("set-cookie"))).toContain("Max-Age=0");
  vi.stubGlobal("fetch", vi.fn(async () => json({ ok:false, code:"auth_bridge_unauthorized" }, 401)));
  const unauthorized = await handleAuthLogout(await makeLogoutRequest(), edgeEnv);
  expect(unauthorized.status).toBe(503); expect(unauthorized.headers.has("set-cookie")).toBe(false);
});

test("API timeout fails explicitly and remains retryable", async () => {
  setup();
  const req = await makeLogoutRequest();
  vi.useFakeTimers();
  let fetchCalled!: () => void;
  const started = new Promise<void>((resolve) => { fetchCalled = resolve; });
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    fetchCalled();
    return new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(Error("aborted"))));
  });
  const pending = handleAuthLogout(req, edgeEnv);
  await started;
  await vi.advanceTimersByTimeAsync(5_000);
  const res = await pending;
  expect(res.status).toBe(503); expect(res.headers.has("set-cookie")).toBe(false);
});

function stalledBody(signal: AbortSignal) {
  return new Response(new ReadableStream({ start(body) {
    body.enqueue(new TextEncoder().encode('{"ok":'));
    signal.addEventListener("abort",()=>body.error(new DOMException("aborted","AbortError")),{once:true});
  } }), {status:200});
}

test("API retains the cookie when bridge headers arrive but its body stalls", async () => {
  setup();
  const req = await makeLogoutRequest();
  vi.useFakeTimers();
  let fetchCalled!: () => void;
  const started = new Promise<void>((resolve) => { fetchCalled = resolve; });
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    fetchCalled();
    return stalledBody(init.signal!);
  });
  const pending = handleAuthLogout(req, edgeEnv);
  await started;
  await vi.advanceTimersByTimeAsync(5_000);
  const res = await pending;
  expect(res.status).toBe(503); expect((await res.json() as any).error).toBe("logout_unconfirmed");
  expect(res.headers.has("set-cookie")).toBe(false);
});

test("lost completion response is resolved by idempotent retry without false initial success", async () => {
  setup(); let revoked=false;
  vi.stubGlobal("fetch", vi.fn(async () => { if(!revoked){revoked=true; throw Error("response lost after revocation");}return json({ok:true}); }));
  const first = await handleAuthLogout(await makeLogoutRequest(), edgeEnv);
  expect((await first.json() as any).ok).toBe(false); expect(first.headers.has("set-cookie")).toBe(false);
  const retry = await handleAuthLogout(await makeLogoutRequest(), edgeEnv);
  expect((await retry.json() as any).ok).toBe(true); expect(String(retry.headers.get("set-cookie"))).toContain("Max-Age=0");
});

test("missing cookie is idempotent and origin/method guards do not contact the bridge", async () => {
  setup(); const fetch=vi.fn(); vi.stubGlobal("fetch",fetch);
  const missing = await handleAuthLogout(await makeLogoutRequest({ cookie: "" }), edgeEnv);
  expect(missing.status).toBe(200); expect((await missing.json() as any).ok).toBe(true);
  for (const [req, status] of [
    [await makeLogoutRequest({ method: "GET" }), 405],
    [await makeLogoutRequest({ origin: "https://other.test" }), 403],
  ] as const) {
    const r = await handleAuthLogout(req, edgeEnv);
    expect(r.status).toBe(status); expect(r.headers.has("set-cookie")).toBe(false);
  }
  expect(fetch).not.toHaveBeenCalled();
});

test.each([null, "http://localhost"])("shared origin guard accepts the existing %s origin posture", async origin => {
  setup(); const fetch=vi.fn(async()=>json({ok:true})); vi.stubGlobal("fetch",fetch);
  const res = await handleAuthLogout(await makeLogoutRequest({ url: "http://localhost/api/auth/logout", origin }), edgeEnv);
  expect(res.status).toBe(200); expect((await res.json() as any).ok).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1); expect(String(res.headers.get("set-cookie"))).toContain("Max-Age=0");
});

test.each(["503", "malformed", "false-success", "network"])("client rejects %s rather than completing logout", async failure => {
  setup(); vi.stubGlobal("fetch",async()=>{if(failure==="network")throw Error("network");return failure==="malformed"?new Response("invalid"):json({ok:failure!=="false-success"},failure==="503"?503:200);});
  await expect(logoutAuthSessionRemote()).rejects.toThrow(message);
});

test("client request timeout is an unconfirmed outcome", async () => {
  setup(); vi.useFakeTimers(); vi.stubGlobal("window", { location:{origin:"https://staging.test"},setTimeout,clearTimeout });
  vi.stubGlobal("fetch",(_url:string, init:RequestInit)=>new Promise((_resolve,reject)=>init.signal!.addEventListener("abort",()=>reject(Error("aborted")))));
  const result=logoutAuthSessionRemote(); const assertion=expect(result).rejects.toThrow(message);
  await vi.advanceTimersByTimeAsync(10_000); await assertion;
});

function controller(events:string[]) {
  let captured!: ReturnType<typeof useWebAppAuthController>;
  function Harness() { captured=useWebAppAuthController({resumeEpoch:0,onSessionLost:()=>{events.push("local-clear");},onSessionMissingAfterBootstrap:()=>{},onSessionReady:()=>{},onSessionResumeReady:()=>{},onDidJustSignIn:()=>{},onAfterSignOut:()=>{events.push("completed");}});return null; }
  renderToStaticMarkup(React.createElement(Harness)); captured.sessionRef.current=fixture; return captured;
}

test("controller preserves local session on failure and clears it only after confirmed retry", async () => {
  setup();const events:string[]=[]; let fail=true;
  vi.stubGlobal("fetch",async()=>{events.push("remote");return json({ok:!fail},fail?503:200);});
  const c=controller(events);
  await expect(c.handleSignOut()).rejects.toThrow(message);
  expect(c.sessionRef.current).toBe(fixture); expect(events).toEqual(["remote"]);
  fail=false; await c.handleSignOut();
  expect(c.sessionRef.current).toBeNull(); expect(events).toEqual(["remote","remote","local-clear","completed"]);
});

test("controller preserves local authentication after body timeout and confirmed retry clears it", async () => {
  vi.useFakeTimers(); setup(); const events:string[]=[]; const c=controller(events);
  vi.stubGlobal("fetch",async(_url:string,init:RequestInit)=>stalledBody(init.signal!));
  const pending=c.handleSignOut(); const rejected=expect(pending).rejects.toThrow(message);
  await vi.advanceTimersByTimeAsync(10_000); await rejected;
  expect(c.sessionRef.current).toBe(fixture); expect(events).toEqual([]);
  vi.stubGlobal("fetch",async()=>json({ok:true}));
  await c.handleSignOut(); expect(c.sessionRef.current).toBeNull();
  expect(events).toEqual(["local-clear","completed"]);
});

test("late refresh cannot restore the session after confirmed logout", async () => {
  setup();const c=controller([]); let resolve!: (value:unknown)=>void;
  ensure.mockImplementation(()=>new Promise(done=>{resolve=done;}));
  vi.stubGlobal("fetch",async()=>json({ok:true}));
  const pending=c.ensureUsableAuthSession(fixture,"late-refresh");
  await c.handleSignOut(); resolve({status:"ready",session:{...fixture,access_token:"late-token"}});
  expect(await pending).toBeNull(); expect(c.sessionRef.current).toBeNull();
});

test("sign out is one click: it shows Signing out, and a failure is announced with the item kept to retry", () => {
  const busy=renderToStaticMarkup(React.createElement(SignOutItem,{busy:true,error:null,onSignOut:()=>{}}));
  expect(busy).toContain("Signing out…"); expect(busy).toContain("disabled");
  const failed=renderToStaticMarkup(React.createElement(SignOutItem,{busy:false,error:SIGN_OUT_FAILED,onSignOut:()=>{}}));
  expect(failed).toContain('role="alert"'); expect(failed).toContain("Couldn&#x27;t sign you out"); expect(failed).toContain("<span>Sign out</span>");
});
