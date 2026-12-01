import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const appDir = process.argv[2] ?? "apps/web";
const assetsDir = join(appDir, "dist", "assets");

const limits = {
  maxSingleJsBytes: readLimit("WEB_BUNDLE_MAX_SINGLE_JS_BYTES", 1_600_000),
  maxIndexJsBytes: readLimit("WEB_BUNDLE_MAX_INDEX_JS_BYTES", 1_000_000),
  // Tightened to 3_400_000 on Nov 23 2026; nudged to 3_460_000 on Dec 1 2026
  // (+14 KiB for unified sticky-bottom scroll, DM pagination, and shared
  // protected blob cache/lightbox across all 4 chat surfaces).
  maxTotalJsBytes: readLimit("WEB_BUNDLE_MAX_TOTAL_JS_BYTES", 3_460_000),
  maxHostOnlyJsBytes: readLimit("WEB_BUNDLE_MAX_HOST_ONLY_JS_BYTES", 800_000),
  // On-demand live video room SDK (Cloudflare RealtimeKit): loaded strictly
  // when a member clicks "Join room" on a Polynet Room event.
  maxCallRoomJsBytes: readLimit("WEB_BUNDLE_MAX_CALL_ROOM_JS_BYTES", 4_200_000),
};

// Chunks only hosts load, on demand (the lesson editor, the host's Members
// table, "Your guide suggests" on a host's Home, owner member-coach
// settings, a pod's settings window, event authoring, and community branding
// crop modals). Members never fetch them, so they have their own budget and the
// total stays what a member can download. (From Rashid's PR #290.)
const HOST_ONLY_CHUNK = /^(LessonEditor|KitMembersPage|KitGuideSuggests|WebCommunityAnalyticsSection|WebCommunityAiAgentSection|WebCommunityAiRulesEditor|CommunityFounderBriefSection|CommunityMemberCoachSettingsSection|CommunityOnboardingSettingsSection|communityMemberCoachTypes|KitPodSettings|KitEventForm|WebCommunityAvatarEditorModal|WebCommunityBannerEditorModal)-/;
// The design lab: loaded on demand at /design-lab on staging only, never by a
// member or a host, so it counts toward neither budget; it is listed so it
// can't grow unseen.
const LAB_CHUNK = /^DesignLab-/;
const CALL_ROOM_CHUNK = /^(KitCallRoomModal|CallRoom-vendor|rtk-)/;

function readLimit(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function formatBytes(value) {
  return `${(value / 1024).toFixed(1)} KiB`;
}

function fail(message) {
  console.error(`web_bundle_budget_check: ${message}`);
  process.exitCode = 1;
}

let files;
try {
  files = readdirSync(assetsDir)
    .filter((name) => name.endsWith(".js"))
    .map((name) => ({
      name,
      bytes: statSync(join(assetsDir, name)).size,
    }))
    .sort((a, b) => b.bytes - a.bytes);
} catch (error) {
  console.error(
    `web_bundle_budget_check: expected built assets under ${assetsDir}; run npm run build first`,
  );
  throw error;
}

const totalJsBytes = files.filter((file) => !HOST_ONLY_CHUNK.test(file.name) && !LAB_CHUNK.test(file.name) && !CALL_ROOM_CHUNK.test(file.name)).reduce((sum, file) => sum + file.bytes, 0);
const labJsBytes = files.filter((file) => LAB_CHUNK.test(file.name)).reduce((sum, file) => sum + file.bytes, 0);
const hostOnlyJsBytes = files.filter((file) => HOST_ONLY_CHUNK.test(file.name)).reduce((sum, file) => sum + file.bytes, 0);
const callRoomJsBytes = files.filter((file) => CALL_ROOM_CHUNK.test(file.name)).reduce((sum, file) => sum + file.bytes, 0);
const largest = files[0] ?? null;
const indexChunk = files.find((file) => file.name.startsWith("index-"));

if (largest && !CALL_ROOM_CHUNK.test(largest.name) && largest.bytes > limits.maxSingleJsBytes) {
  fail(
    `largest JS chunk ${largest.name} is ${formatBytes(largest.bytes)}, limit ${formatBytes(limits.maxSingleJsBytes)}`,
  );
}
if (indexChunk && indexChunk.bytes > limits.maxIndexJsBytes) {
  fail(
    `app shell chunk ${indexChunk.name} is ${formatBytes(indexChunk.bytes)}, limit ${formatBytes(limits.maxIndexJsBytes)}`,
  );
}
if (totalJsBytes > limits.maxTotalJsBytes) {
  fail(
    `total JS is ${formatBytes(totalJsBytes)}, limit ${formatBytes(limits.maxTotalJsBytes)}`,
  );
}

if (hostOnlyJsBytes > limits.maxHostOnlyJsBytes) {
  fail(
    `host-only JS is ${formatBytes(hostOnlyJsBytes)}, limit ${formatBytes(limits.maxHostOnlyJsBytes)}`,
  );
}

if (callRoomJsBytes > limits.maxCallRoomJsBytes) {
  fail(
    `call-room JS is ${formatBytes(callRoomJsBytes)}, limit ${formatBytes(limits.maxCallRoomJsBytes)}`,
  );
}

if (process.exitCode) {
  console.error("Largest JS chunks:");
  for (const file of files.slice(0, 8)) {
    console.error(`- ${file.name}: ${formatBytes(file.bytes)}`);
  }
} else {
  console.log(
    `web_bundle_budget_check: ok (${files.length} JS chunks, total ${formatBytes(totalJsBytes)}, host-only ${formatBytes(hostOnlyJsBytes)}, call-room ${formatBytes(callRoomJsBytes)}, design lab ${formatBytes(labJsBytes)})`,
  );
}
