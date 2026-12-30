import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deployWeb } from "./deploy_web_assets.mjs";

const prev = "a".repeat(40);
const next = "b".repeat(40);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function build(sha: string) {
  const tag = sha.slice(0, 8);
  return new Map(Object.entries({
    "/index.html": '<script src="/assets/index-' + tag + '.js"></script><link href="/assets/app-' + tag + '.css">',
    "/version.json": JSON.stringify({ buildId: sha, environment: "production" }),
    ["/assets/index-" + tag + ".js"]: sha + ' import("./WebCommunityHost-' + tag + '.js")',
    ["/assets/WebCommunityHost-" + tag + ".js"]: 'import("./settings-' + tag + '.js")',
    ["/assets/settings-" + tag + ".js"]: sha,
    ["/assets/app-" + tag + ".css"]: "url(/assets/type-12345678.woff2)",
    "/assets/type-12345678.woff2": "shared font",
  }));
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "web-rollout-"));
  dirs.push(dir);
  mkdirSync(join(dir, "assets"));
  for (const [name, bytes] of build(next)) writeFileSync(join(dir, name), bytes);
  const original = build(prev);
  original.set("/assets/older-cccccccc.js", "older");
  const releases = [original];
  const delays: number[] = [];
  const options = {
    environment: "production", sha: next, previousSha: prev, dir,
    sleep: async (ms: number) => { delays.push(ms); },
    log: () => {},
    read: async (url: string) => {
      expect(new URL(url).origin).toBe("https://www.polynet.ai");
      const path = new URL(url).pathname;
      const bytes = releases.at(-1)!.get(path);
      if (!bytes) throw Error("404 " + path);
      return Buffer.from(bytes);
    },
    deploy: () => {
      const files = new Map<string, string>();
      for (const path of ["/index.html", "/version.json", ...readdirSync(join(dir, "assets")).map(n => "/assets/" + n)]) {
        files.set(path, readFileSync(join(dir, path), "utf8"));
      }
      releases.push(files);
    },
  };
  return { options, original, releases, delays };
}

describe("web release overlap", () => {
  it("keeps both graphs available across the switch including lazy imports and shared fonts", async () => {
    const { options, releases, delays } = setup();
    const { read } = options;
    options.read = async url => {
      if (delays.length === 8 && url.includes("WebCommunityHost-b")) throw Error("404");
      return read(url);
    };
    await deployWeb(options);
    expect(delays).toEqual(Array(11).fill(10000));
    expect(releases).toHaveLength(3);
    for (const [i, files] of releases.entries()) {
      const active = build(i === 2 ? next : prev);
      expect(files.get("/index.html")).toEqual(active.get("/index.html"));
      expect(files.get("/version.json")).toEqual(active.get("/version.json"));
      if (!i) continue;
      for (const [name, bytes] of [...build(prev), ...build(next)]) {
        if (name.startsWith("/assets/")) expect(files.get(name)).toBe(bytes);
      }
      expect(files.has("/assets/older-cccccccc.js")).toBe(false);
    }
  });

  it("leaves the old page active if a nested chunk never becomes available", async () => {
    const { options, releases } = setup();
    const { read } = options;
    options.read = async url => {
      if (url.endsWith("settings-bbbbbbbb.js")) throw Error("404");
      return read(url);
    };
    await expect(deployWeb(options)).rejects.toThrow(/404|stabilize/);
    expect(releases).toHaveLength(2);
    expect(releases[1].get("/index.html")).toBe(build(prev).get("/index.html"));
    expect(readFileSync(join(options.dir, "index.html"), "utf8")).toBe(build(next).get("/index.html"));
  });

  it("does not publish the candidate after an interrupted first upload", async () => {
    const { options, releases } = setup();
    const { deploy } = options;
    options.deploy = () => { deploy(); throw Error("interrupted"); };
    await expect(deployWeb(options)).rejects.toThrow("interrupted");
    expect(releases).toHaveLength(2);
    expect(releases[1].get("/version.json")).toBe(build(prev).get("/version.json"));
  });

  it("refuses changed immutable bytes, stale versions and an incomplete snapshot before deploying", async () => {
    const { options, original, releases } = setup();
    await expect(deployWeb({ ...options, previousSha: next })).rejects.toThrow("Unexpected web release");
    original.set("/assets/type-12345678.woff2", "changed");
    await expect(deployWeb(options)).rejects.toThrow("collision");
    original.delete("/assets/settings-aaaaaaaa.js");
    await expect(deployWeb(options)).rejects.toThrow("404");
    expect(releases).toHaveLength(1);
  });

  it("stops when the build emits an asset the collector cannot preserve", async () => {
    const { options, releases } = setup();
    writeFileSync(join(options.dir, "assets", "other.js"), "not discovered");
    await expect(deployWeb(options)).rejects.toThrow("Untracked build asset");
    expect(releases).toHaveLength(1);
  });

  it("rechecks an already published build without removing retained files", async () => {
    const { options, releases } = setup();
    for (const [name, bytes] of build(next)) releases[0].set(name, bytes);
    await deployWeb({ ...options, previousSha: next });
    expect(releases).toHaveLength(1);
    expect(releases[0].has("/assets/settings-aaaaaaaa.js")).toBe(true);
  });
});
