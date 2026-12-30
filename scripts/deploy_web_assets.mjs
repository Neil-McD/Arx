// Cloudflare selects a Worker version per request. Keep the active shell until
// its replacement's entire asset graph is available on the public origin.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCTION_AUTHORITY, WRANGLER_CLI } from "./lib/releaseProduction.mjs";

const origins = {
  production: PRODUCTION_AUTHORITY.productionOrigin,
  staging: "https://polynet-web-staging.polynet-ai.workers.dev",
};
const assetName = /^[\w.-]+-[\w-]{8}\.(?:m?js|css|ttf|woff2?|png|webp|svg|avif|jpg|wasm)$/;
const wait = ms => new Promise(done => setTimeout(done, ms));

async function readPublic(url) {
  const res = await fetch(url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000) });
  const mime = res.headers.get("content-type") ?? "";
  if (res.status !== 200 || (/\.m?js$/.test(url) && !/javascript/i.test(mime)) ||
      (url.endsWith(".css") && !/^text\/css\b/i.test(mime)) ||
      (!url.endsWith(".html") && /text\/html/i.test(mime))) {
    throw new Error("Unexpected response " + res.status + " " + mime + " for " + url);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length) throw new Error("Empty web asset " + url);
  return bytes;
}

function shell(index, version, environment, sha) {
  const info = JSON.parse(version.toString());
  const entry = index.toString().match(/<script\b[^>]*\bsrc="\/assets\/(index-[\w-]{8}\.js)"/)?.[1];
  if (!entry || !/^[a-f0-9]{40}$/.test(info.buildId) || info.environment !== environment ||
      (sha && info.buildId !== sha)) throw new Error("Unexpected web release on " + environment);
  return { index, version, entry, sha: info.buildId };
}

// Walk literal Vite URLs (including lazy imports and CSS fonts), never arbitrary
// links. Check coverage against the fresh build so output changes fail closed.
async function collect(page, read) {
  const assets = new Map();
  const queue = new Set();
  function discover(bytes) {
    for (const [, name] of bytes.toString().matchAll(/["'\x60(](?:\.\/|\/?assets\/)?([\w.-]+-[\w-]{8}\.\w+)(?=[#?)"'\x60\s]|$)/g)) {
      if (assetName.test(name)) queue.add(name);
    }
    if (queue.size > 1000) throw new Error("Unexpected web asset count");
  }
  discover(page.index);
  while (queue.size > assets.size) {
    const batch = [...queue].filter(name => !assets.has(name)).slice(0, 8);
    await Promise.all(batch.map(async name => {
      const bytes = await read(name);
      assets.set(name, bytes);
      if (/\.(m?js|css)$/.test(name)) discover(bytes);
    }));
  }
  if (!assets.get(page.entry)?.includes(page.sha)) throw new Error("Entry does not match declared version");
  return { ...page, assets };
}

export async function snapshot(origin, environment, sha, read = readPublic) {
  const [index, version] = await Promise.all(["/index.html", "/version.json"].map(path => read(origin + path)));
  return collect(shell(index, version, environment, sha), name => read(origin + "/assets/" + name));
}

export async function builtRelease(dir, environment, sha) {
  const local = path => readFileSync(join(dir, path));
  const page = shell(local("index.html"), local("version.json"), environment, sha);
  const release = await collect(page, name => local("assets/" + name));
  for (const name of readdirSync(join(dir, "assets"))) {
    if (!name.endsWith(".map") && !release.assets.has(name)) throw new Error("Untracked build asset " + name);
  }
  return release;
}

async function checkFiles(origin, files, read) {
  const names = [...files.keys()];
  for (let i = 0; i < names.length; i += 8) {
    await Promise.all(names.slice(i, i + 8).map(async name => {
      const bytes = await read(origin + "/assets/" + name);
      if (!bytes.equals(files.get(name))) throw new Error("Web asset changed: " + name);
    }));
  }
}

export async function deployWeb({
  dir, environment, sha, previousSha, deploy, read = readPublic, sleep = wait, log = console.log,
}) {
  const origin = origins[environment];
  if (!origin || !["staging", "production"].includes(environment)) throw new Error("Unknown release target");
  const next = await builtRelease(dir, environment, sha);
  // Retry a transient read on the live build before the first upload. During
  // propagation every failed read must reset the consecutive sample count.
  const live = await snapshot(origin, environment, previousSha, async url => {
    try { return await read(url); } catch {
      await sleep(1000);
      return read(url);
    }
  });
  const combined = new Map(next.assets);
  for (const [name, bytes] of live.assets) {
    if (combined.has(name) && !combined.get(name).equals(bytes)) throw new Error("Immutable asset collision: " + name);
    combined.set(name, bytes);
  }
  if (live.sha === next.sha && live.index.equals(next.index)) {
    // Re-deploying just the current files would discard the previous release.
    await checkFiles(origin, next.assets, read);
    return;
  }

  // Copy only the directly preceding release, never files it retained for
  // older clients. Both uploads use exactly the same static asset directory.
  for (const [name, bytes] of live.assets) {
    if (!next.assets.has(name)) writeFileSync(join(dir, "assets", name), bytes, { flag: "wx" });
  }
  function select(page) {
    writeFileSync(join(dir, "index.html"), page.index);
    writeFileSync(join(dir, "version.json"), page.version);
  }
  log("Preparing " + combined.size + " web assets for " + live.sha + " and " + sha);
  select(live);
  try {
    await deploy();
    // The previous incident spanned about a minute. Require a propagation
    // window AND consecutive matches, including a lazy community chunk.
    const probes = new Map([...combined].filter(([name]) =>
      name === live.entry || name === next.entry || /^WebCommunity(Host|SettingsSection)-/.test(name)));
    let matches = 0;
    let ready = false;
    for (let attempt = 1; attempt <= 18; attempt++) {
      await sleep(10000);
      try {
        const [index, version] = await Promise.all(["/index.html", "/version.json"].map(path => read(origin + path)));
        if (!index.equals(live.index) || !version.equals(live.version)) throw new Error("Active release changed");
        await checkFiles(origin, probes, read);
        matches++;
        if (attempt >= 9 && matches >= 3) {
          await checkFiles(origin, combined, read);
          ready = true;
          break;
        }
      } catch (error) {
        matches = 0;
        if (attempt === 18) throw error;
        log("Waiting for web assets: " + error.message);
      }
    }
    if (!ready) throw new Error("Web assets did not stabilize");
  } finally {
    select(next);
  }
  log("Publishing " + next.entry + " with " + live.entry + " retained");
  await deploy();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [environment, previousSha, ...args] = process.argv.slice(2);
  if (process.env.GITHUB_ACTIONS !== "true" || !process.env.GITHUB_SHA) throw new Error("Only deploy from GitHub Actions");
  await deployWeb({
    dir: resolve("apps/web/dist"), environment, sha: process.env.GITHUB_SHA,
    previousSha: previousSha || undefined,
    deploy: () => execFileSync("npx", [...WRANGLER_CLI, "deploy", "--env", environment, "--keep-vars", ...args], { stdio: "inherit" }),
  });
}
