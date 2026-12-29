import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import schema from "./schema";
import { communityAppJoinProjection, doorstepSummary } from "./communityAppJoin";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);

// The doorstep (the Join page on a community's twin) shows what members get:
// the live courses in the founder's order with their lesson counts, who runs
// it, the banner, and each plan's price on its own.
test("the doorstep's data: live courses with lesson counts, the host by name, the price on its own", async () => {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const projection = await t.run(async (ctx) => {
    const ownerId = await ctx.db.insert("users", {
      authSubject: "rashid-subject", displayName: "rashid_h", handle: "rashid", normalizedHandle: "rashid", createdAt: now, updatedAt: now,
    });
    await ctx.db.insert("userProfileDetails", { userId: ownerId, displayName: "Rashid", createdAt: now, updatedAt: now } as any);
    // The owner's Stripe account can take card payments, so the plan is on sale.
    await ctx.db.insert("userStripeConnectAccounts", {
      userId: ownerId, stripeAccountId: "acct_club", accountType: "express", country: "US", transfersEnabled: true, status: "ready",
      detailsSubmitted: true, chargesEnabled: true, payoutsEnabled: true, requirementsCurrentlyDue: [], requirementsEventuallyDue: [],
      createdAt: now, updatedAt: now,
    });
    const communityId = await ctx.db.insert("communities", {
      ownerId, slug: "club", name: "Club", oneLiner: "Get 12 hours of work done in 2.", visibility: "published",
      inferenceFundingPolicy: "managed_required", entryPolicy: "paid_subscription", activeMemberCount: 2, createdAt: now, updatedAt: now,
    } as any);
    await ctx.db.insert("communityPricePoints", {
      communityId, billingPeriod: "monthly", name: "Monthly", amountBaseUnits: 2900, currency: "usd", currencyDecimals: 2,
      isCurrent: true, providerAccountId: "acct_x", providerPriceId: "price_x", createdAt: now, updatedAt: now,
    });
    const course = async (name: string, sortOrder: number, status: "live" | "draft", lessons: string[], descriptionMd?: string) => {
      const moduleId = await ctx.db.insert("communityResourceModules", {
        communityId, createdByUserId: ownerId, name, status, sortOrder,
        bannerUrl: "https://example.org/" + sortOrder, bannerFocusX: 0.4, bannerZoom: 1.5, createdAt: now, updatedAt: now, ...(descriptionMd ? { descriptionMd } : {}),
      });
      for (const [index, title] of lessons.entries()) {
        await ctx.db.insert("communityResources", {
          communityId, moduleId, createdByUserId: ownerId, type: "post", role: "page", status: "published", title, bodyChars: 120, pinned: false,
          sortOrder: index, createdAt: now, updatedAt: now,
        } as any);
      }
    };
    await course("Lean Workflow", 2000, "live", ["One", "Two"], "Cut the **busy work**.\n\nMore later.");
    await course("High Performance Workbook", 1000, "live", ["A", "B", "C"], "## Start here\nA [daily routine](https://x.example) for deep work.");
    await course("Unfinished", 500, "draft", ["Draft lesson"]);
    await course("No lessons yet", 3000, "live", []);
    const community = await ctx.db.get(communityId);
    return communityAppJoinProjection(ctx, community as any, null);
  });
  expect(projection.community).toMatchObject({
    name: "Club", one_liner: "Get 12 hours of work done in 2.", banner_url: null, host: { name: "Rashid" },
    courses: [
      { title: "High Performance Workbook", summary: "Start here A daily routine for deep work.", lessons: 3 },
      { title: "Lean Workflow", summary: "Cut the busy work.", lessons: 2 },
    ],
  });
  expect(projection.community.courses.map(c => c.banner_url)).toEqual(["https://example.org/1000", "https://example.org/2000"]);
  expect(projection.community.courses[0]).toMatchObject({ banner_focus_x: 0.4, banner_zoom: 1.5 });
  expect(projection.community.courses[0]).not.toHaveProperty("banner_storage_id");
  expect(projection.plans).toEqual([{ billing_period: "monthly", name: "Monthly", label: "Join $29/month", price: "$29", plan: null, title: "Monthly", includes: [] }]);
});

test("a course's line is its first paragraph as plain words, cut at a word", () => {
  expect(doorstepSummary(null)).toBeNull();
  expect(doorstepSummary("  \n\n ")).toBeNull();
  expect(doorstepSummary("> Eat for *steady* energy.\n\nSecond paragraph.")).toBe("Eat for steady energy.");
  const long = doorstepSummary(Array.from({ length: 40 }, () => "focus").join(" "));
  expect(long?.endsWith("focus…")).toBe(true);
  expect(long!.length).toBeLessThanOrEqual(181);
});

// The middle of the funnel: acting on the doorstep (joining, asking, starting a
// checkout) is counted once per person per half hour, between visits and new members.
test("acting on the doorstep counts as started joining, once per person a while", async () => {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const { communityId, visitorId } = await t.run(async (ctx) => {
    const user = (handle: string) => ctx.db.insert("users", {
      authSubject: `${handle}-subject`, displayName: handle, handle, normalizedHandle: handle, createdAt: now, updatedAt: now,
    });
    const ownerId = await user("owner");
    const visitorId = await user("visitor");
    const communityId = await ctx.db.insert("communities", {
      ownerId, slug: "club", name: "Club", visibility: "published", inferenceFundingPolicy: "managed_required",
      entryPolicy: "approval", activeMemberCount: 1, createdAt: now, updatedAt: now,
    } as any);
    return { communityId, visitorId };
  });
  const { api } = await import("./_generated/api");
  const visitor = t.withIdentity({ subject: "visitor-subject" });
  const asVisitor = { communitySlug: "club", authSubject: "visitor-subject" };
  await visitor.mutation(api.communityLanding.joinCommunityFromLanding, asVisitor);
  await visitor.mutation(api.communityLanding.cancelCommunityJoinRequestFromLanding, asVisitor);
  await visitor.mutation(api.communityLanding.joinCommunityFromLanding, asVisitor);
  void communityId;
  const started = await t.run(async (ctx) => (await ctx.db.query("communityAnalyticsEvents").collect())
    .filter((row) => row.eventType === "funnel_join_started").map((row) => [row.visitorKey, row.userId]));
  expect(started).toEqual([[`user:${visitorId}`, visitorId]]);
});
