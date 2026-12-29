import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import Stripe from "stripe";

const staging = "quick-porcupine-949";
const events = [
  "checkout.session.completed", "invoice.payment_failed", "invoice.paid", "customer.subscription.updated",
  "customer.subscription.deleted", "refund.created", "refund.updated", "charge.refunded",
];

export async function until<T>(label: string, read: () => Promise<T | null | undefined>, seconds = 35): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  do {
    const result = await read();
    if (result != null) return result;
    await delay(800);
  } while (Date.now() < deadline);
  throw new Error("Timeout waiting for " + label);
}

export function requireTestKey(key: string) {
  if (!/^sk_test_[a-zA-Z0-9]+$/.test(key)) throw new Error("A Stripe sandbox key is required");
}

export function selectSeller(accounts: Pick<Stripe.ApiList<Stripe.Account>, "has_more" | "data">) {
  assert(!accounts.has_more, "Review the staging account selection before testing");
  const sellers = accounts.data.filter(a => a.type === "express" && a.country === "US" &&
    a.charges_enabled && a.payouts_enabled && a.capabilities?.card_payments === "active" &&
    a.tos_acceptance?.service_agreement !== "recipient" && a.metadata?.user_id);
  assert.equal(sellers.length, 1, "Require exactly one eligible Polynet test Express seller");
  return sellers[0];
}

function readTestKey() {
  try {
    return execFileSync("node_modules/.bin/convex", [
      "env", "get", "STRIPE_SECRET_KEY", "--deployment", staging,
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000,
      env: { ...process.env, CONVEX_DEPLOYMENT: "dev:" + staging } }).trim();
  } catch {
    throw new Error("Cannot read the Polynet staging key. Check Convex staging access.");
  }
}

export async function openSandbox() {
  // Read one value from the pinned staging deployment. Never inherit the
  // application's normal Stripe key, write it to a file or pass it via argv.
  const key = readTestKey();
  requireTestKey(key);
  const stripe = new Stripe(key, { timeout: 20_000, maxNetworkRetries: 1 });
  const platform = await stripe.accounts.retrieve();
  assert.equal(platform.business_profile?.name ?? platform.settings?.dashboard?.display_name, "Polynet");
  assert.equal((await stripe.balance.retrieve()).livemode, false);
  const seller = selectSeller(await stripe.accounts.list({ limit: 100 }));
  const opts = { stripeAccount: seller.id };
  assert.equal((await stripe.balance.retrieve({}, opts)).livemode, false);
  const endpoints = (await stripe.webhookEndpoints.list({ limit: 100 })).data.filter(e =>
    e.url === "https://" + staging + ".convex.site/billing/stripe_webhook" && !e.livemode && e.status === "enabled"
    && events.every(type => e.enabled_events.includes("*") || (e.enabled_events as string[]).includes(type)));
  assert(endpoints.some(e => e.application) && endpoints.some(e => !e.application),
    "Confirm both staging Stripe webhook destinations and their event selections");
  return { stripe, seller, opts, key };
}

export type Sandbox = Awaited<ReturnType<typeof openSandbox>>;

// Query only the receipts for events we actually consumed. The hosted backend
// has no matching checkout, so a verified receipt can legitimately be ignored.
export async function checkStagingReceipts(ids: string[]) {
  assert(ids.length > 0 && ids.every(id => /^evt_[a-zA-Z0-9]+$/.test(id)));
  const query = `
    const ids = ${JSON.stringify(ids)};
    const receipts = [];
    for (const id of ids) {
      const row = await ctx.db.query("criticalAuditEvents").withIndex("by_eventKey",
        q => q.eq("eventKey", "stripe_webhook_received:" + id)).unique();
      if (row?.metadata?.webhookScope === "connect" && row.status === "started") receipts.push(true);
    }
    return receipts.length;`;
  await until("hosted staging receipts", async () => {
    let result;
    try {
      result = execFileSync("node_modules/.bin/convex", [
        "run", "--deployment", staging, "--inline-query", query,
      ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000,
        env: { ...process.env, CONVEX_DEPLOYMENT: "dev:" + staging } });
    } catch {
      throw new Error("Could not read signed event receipts on staging");
    }
    return Number(result.trim()) === ids.length ? true : null;
  }, 60);
  console.info("Signed Connect events received at hosted staging", ids.length);
}

// Stripe CLI signs and forwards actual test events. Receive on loopback, then
// send only matches for our new test resources to the in-memory Convex route.
export async function listen({ key, stripe, seller }: Sandbox) {
  const inbox: Array<{ event: Stripe.Event; body: string; signature: string }> = [];
  const path = "/events/" + randomUUID();
  let checkout: { path: string; url: string } | null = null;
  let secret = "";
  const server = createServer(async (req, res) => {
    if (checkout && req.method === "GET" && req.url === checkout.path) {
      res.writeHead(303, { Location: checkout.url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      res.end();
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/c/")) {
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      res.end("Polynet sandbox checkout return");
      return;
    }
    if (req.method !== "POST" || req.url !== path) return res.writeHead(404).end();
    try {
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1_000_000) return res.writeHead(413).end();
      }
      const signature = String(req.headers["stripe-signature"] ?? "");
      const event = stripe.webhooks.constructEvent(body, signature, secret);
      if (!event.livemode && event.account === seller.id && events.includes(event.type)) {
        inbox.push({ event, body, signature });
      }
      res.writeHead(200).end();
    } catch { res.writeHead(400).end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const origin = "http://127.0.0.1:" + addr.port;
  const cli = spawn("stripe", [
    "listen", "--events-from", "@accounts", "--events", events.join(","),
    "--forward-connect-to", origin + path,
  ], { stdio: ["ignore", "pipe", "pipe"], env: {
    HOME: process.env.HOME, PATH: process.env.PATH, STRIPE_API_KEY: key,
    STRIPE_CLI_TELEMETRY_OPTOUT: "1", NO_COLOR: "1",
  } });
  let stopped = false;
  cli.once("error", () => { stopped = true; });
  cli.once("exit", () => { stopped = true; });
  for (const stream of [cli.stderr, cli.stdout]) {
    stream.setEncoding("utf8");
    stream.on("data", (text: string) => {
      const found = text.match(/whsec_[A-Za-z0-9]+/);
      if (found) secret = found[0];
    });
  }
  const close = () => {
    cli.kill("SIGTERM");
    server.close();
    server.closeAllConnections();
    inbox.length = 0;
  };
  function ensureRunning() {
    if (stopped) throw new Error("Stripe CLI listener unavailable. Verify the installed CLI and test-mode access.");
  }
  try {
    await until("Stripe CLI readiness", async () => { ensureRunning(); return secret || null; }, 15);
  } catch (e) { close(); throw e; }
  return {
    origin, secret, close,
    async recover(invoice: Stripe.Invoice) {
      const url = invoice.hosted_invoice_url;
      assert(!invoice.livemode && invoice.status === "open" && invoice.amount_remaining === 2950);
      assert(url && new URL(url).origin === "https://invoice.stripe.com");
      checkout = { path: "/sandbox/" + randomUUID(), url };
      console.info("Test only · recover original USD 29.50 invoice · " + origin + checkout.path);
      try {
        await until("hosted invoice payment", async () => {
          ensureRunning();
          return inbox.find(item => item.event.type === "invoice.paid" && item.event.data.object.id === invoice.id);
        }, 360);
      } finally {
        checkout = null;
      }
    },
    async pay(session: Stripe.Checkout.Session) {
      assert(session.livemode === false && session.id.startsWith("cs_test_"));
      assert(session.url && new URL(session.url).origin === "https://checkout.stripe.com");
      assert.equal(session.amount_total, 2950);
      checkout = { path: "/sandbox/" + randomUUID(), url: session.url };
      console.info("Test only · USD 29.50 · Stripe test card · " + origin + checkout.path);
      try {
        await until("hosted sandbox checkout", async () => {
          ensureRunning();
          return inbox.find(item => item.event.type === "checkout.session.completed" && item.event.data.object.id === session.id);
        }, 360);
      } finally {
        checkout = null;
      }
    },
    async wait(type: Stripe.Event.Type, matches: (obj: Stripe.Event.Data.Object) => boolean) {
      return await until(type, async () => {
        ensureRunning();
        return inbox.find(item => item.event.type === type && matches(item.event.data.object));
      });
    },
  };
}
