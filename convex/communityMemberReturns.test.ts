/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { nextWebVisit, readMemberReturns } from "./communityMemberReturns";
import schema from "./schema";

const modules = import.meta.glob(["./_generated/**/*.*s"]);
const DAY = 86_400_000;
const JOIN = Date.UTC(2026, 0, 17, 10, 12);
const at = (day: number) => JOIN + day * DAY;

test("day 7 and week 4 have exact half-open bounds and one timestamp each", () => {
  const first = { firstAt: JOIN };
  expect(nextWebVisit(JOIN, undefined, at(7))).toBeUndefined();
  expect(nextWebVisit(JOIN, {}, JOIN - 1)).toBeUndefined();
  expect(nextWebVisit(JOIN, {}, JOIN)).toEqual(first);
  for (const [start, end, field] of [[7, 8, "day7At"], [21, 28, "week4At"]] as const) {
    expect(nextWebVisit(JOIN, first, at(start) - 1)).toBeUndefined();
    expect(nextWebVisit(JOIN, first, at(start))).toEqual({ ...first, [field]: at(start) });
    expect(nextWebVisit(JOIN, first, at(end) - 1)).toEqual({ ...first, [field]: at(end) - 1 });
    expect(nextWebVisit(JOIN, first, at(end))).toBeUndefined();
    expect(nextWebVisit(JOIN, { ...first, [field]: at(start) }, at(start) + 1)).toBeUndefined();
    const lateFirst = nextWebVisit(JOIN, {}, at(start));
    expect(lateFirst).toEqual({ firstAt: at(start) });
    expect(nextWebVisit(JOIN, lateFirst, at(end) - 1)).toBeUndefined();
  }
  expect(nextWebVisit(JOIN, {}, at(28))).toBeUndefined();
  expect(nextWebVisit(JOIN, { firstAt: at(7) }, at(21))).toEqual({ firstAt: at(7), week4At: at(21) });
});

async function fixture(ctx: MutationCtx) {
  const times = { createdAt: at(-10), updatedAt: JOIN };
  const user = (authSubject: string) => ctx.db.insert("users", { authSubject, ...times });
  const ownerId = await user("owner");
  const club = (slug: string) => ctx.db.insert("communities", {
    ownerId, slug, name: slug, visibility: "published", entryPolicy: "open",
    inferenceFundingPolicy: "managed_required", ...times,
  });
  const communityId = await club("club");
  const add = async (name: string, createdAt = JOIN, webVisits?: Doc<"communityMemberships">["webVisits"]) => {
    const userId = name === "owner" ? ownerId : await user(name);
    await ctx.db.insert("communityMemberships", {
      communityId, userId, role: "member", state: name === "removed" ? "removed" : "active",
      createdAt, updatedAt: createdAt, webVisits,
    });
    return userId;
  };
  const report = (now = at(28), since = at(-10), limit = 200) =>
    readMemberReturns(ctx, { communityId, ownerId, since, now, limit });
  return { ownerId, communityId, add, club, report, times };
}

test("only completed windows count, sampled independently of newer admissions and the owner", async () => {
  const t = convexTest(schema, modules);
  await t.run(async ctx => {
    const { add, report } = await fixture(ctx);
    await add("legacy");
    await add("owner", JOIN, {});
    expect((await report()).week4).toMatchObject({ eligible: 1, tracked: 0, returned: 0, visit_rate: null });
    await add("removed", JOIN, {});
    await add("older", JOIN - 1, { firstAt: JOIN, day7At: at(7) });
    await add("recent", at(20), { firstAt: at(20), day7At: at(27) });
    await add("new", at(20) + 1, {});
    await add("today", at(28), {});
    const period = await report(at(28), at(8));
    expect(period.week4).toEqual({
      eligible: 3, tracked: 2, returned: 0, visit_rate: 0, participated: 0, participation_rate: 0, is_capped: false,
    });
    expect(period.day7).toEqual({
      eligible: 3, tracked: 2, returned: 1, visit_rate: 0.5, participated: 0, participation_rate: 0, is_capped: false,
    });
    const capped = await report(at(28), at(-10), 1);
    expect(capped.day7).toMatchObject({ eligible: 1, returned: 1, is_capped: true });
    expect(capped.week4).toMatchObject({ eligible: 1, returned: 0, is_capped: true });
    const recent = await report(at(28), at(21));
    expect(recent.day7).toMatchObject({ eligible: 1, tracked: 1, visit_rate: 1, is_capped: false });
    expect(recent.week4.eligible).toBe(3);
    expect((await report(at(8) - 2)).day7).toMatchObject({ eligible: 0, participation_rate: null, visit_rate: null });
  });
});

test("counts distinct human contributors and lesson completers without inferring a visit", async () => {
  const t = convexTest(schema, modules);
  await t.run(async ctx => {
    const { ownerId, communityId, add, club, report, times } = await fixture(ctx);
    const author = await add("author");
    const respondent = await add("respondent");
    const student = await add("student");
    const excluded = await add("excluded");
    const message = (actorUserId: Id<"users">, createdAt: number, key: string) => ({
      communityId, actorUserId, actorType: "human" as const, status: "live" as const, visibilityScope: "community" as const,
      idempotencyKey: key, contentSummary: "Private fixture text", createdAt, updatedAt: createdAt, reactionSummary: [],
    });
    const post = (overrides: Partial<Doc<"communityInteractionRoots">>, key: string) =>
      ctx.db.insert("communityInteractionRoots", {
        ...message(excluded, at(7), key), kind: "discussion", replyCount: 0, ...overrides,
      });
    const rootId = await post({ actorUserId: author }, "start");
    await post({ actorUserId: author, createdAt: at(8) - 1 }, "again");
    const reply = (seq: number, overrides: Partial<Doc<"communityInteractionReplies">>) =>
      ctx.db.insert("communityInteractionReplies", {
        ...message(excluded, at(8) - 1, "reply-" + seq), rootId, seq, ...overrides,
      });
    await reply(1, { actorUserId: respondent, visibilityScope: "public" });
    await reply(2, { viaAi: true });
    await reply(3, { visibilityScope: "admin" });
    await reply(4, { status: "hidden" });
    await post({ visibilityScope: "private" }, "private");
    await post({ actorType: "community_agent" }, "agent");
    await post({ viaAi: true }, "ai");
    await post({ status: "deleted" }, "deleted");
    await post({ createdAt: at(7) - 1 }, "before");
    await post({ createdAt: at(8) }, "after");
    await post({ communityId: await club("elsewhere") }, "another");
    await post({ actorUserId: author, createdAt: at(21) }, "fourth");
    const moduleId = await ctx.db.insert("communityResourceModules", {
      communityId, name: "Course", sortOrder: 0, createdByUserId: ownerId, ...times,
    });
    const resourceId = await ctx.db.insert("communityResources", {
      communityId, moduleId, title: "Lesson", type: "document", pinned: false, createdByUserId: ownerId, ...times,
    });
    await ctx.db.insert("communityLessonProgress", { communityId, resourceId, userId: student, completedAt: at(28) - 1 });
    await ctx.db.insert("communityLessonProgress", { communityId, resourceId, userId: excluded, completedAt: at(28) });
    const result = await report();
    expect(result.day7).toMatchObject({ eligible: 4, participated: 2, participation_rate: 0.5, visit_rate: null });
    expect(result.week4).toMatchObject({ eligible: 4, participated: 2, participation_rate: 0.5, visit_rate: null });
    expect(JSON.stringify(result)).not.toContain("Private fixture text");
  });
});
