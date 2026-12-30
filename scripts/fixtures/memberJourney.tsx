import React from "react";
import { flushSync } from "react-dom";
import type { Root } from "react-dom/client";
import { buildCommunityOnboardingArrival, rankStartingPlanFromText } from "../../shared/communityOnboarding";
import { memberNextSteps } from "../../shared/communityHomeMoments";
import { applyShellVariantToKnownPath, readAppRouteFromLocation } from "../../shared/webAppRouteState";
import { WebCommunityHomeSection } from "../../apps/web/src/components/WebCommunityHomeSection";
import { CommunityMembersPagePanel } from "../../apps/web/src/components/ChannelRosterPanel";
import { CommunityChannelSessionContext } from "../../apps/web/src/components/CommunityChannelSessionContext";
import { buildWebCommunityAgentHomeProps } from "../../apps/web/src/controllers/buildWebCommunityAgentHomeProps";
import { useWebActiveCommunityShellController } from "../../apps/web/src/controllers/useWebActiveCommunityShellController";
import { useWebAppActivityController } from "../../apps/web/src/controllers/useWebAppActivityController";
import { KitClassroom } from "../../apps/web/src/v1/KitClassroom";
import { KitAnalyticsPage } from "../../apps/web/src/v1/KitAnalyticsPage";
import { readMemberPreviewCommunityId, writeMemberPreview } from "../../shared/communityMemberPreview";
import { COMMUNITY_PRESENCE_HEARTBEAT_INTERVAL_MS } from "../../shared/communityPresenceContract";
import { useCommunityAdminController } from "../../shared/useCommunityAdminController";
import { useCommunityAdminAnalyticsLifecycle } from "../../shared/useCommunityAdminAnalyticsLifecycle";

type Proof = {
  root: Root;
  test: (name: string, run: () => Promise<void>) => Promise<void>;
  tick: () => Promise<void>;
  assert: (condition: unknown, description: string) => void;
  mountHook: (hook: (props: any) => any, initial: any) => Promise<any>;
};

export async function proveMemberJourney({ root, test, tick, assert, mountHook }: Proof) {
  const globals = window as any;
  const { fixtureRequest, fixtureWatch, __ARX_RUNTIME__ } = globals;
  const original = location.href;
  const viewer = { user: { id: "reader" } };
  const ensureSession = async (session: unknown) => session;
  const course = { moduleId: "clouds", moduleName: "Weather", onlyCourse: true, firstLessonTitle: "Spot a cloud", totalLessons: 2 };
  const snapshot = { newMembers: { count: 0 }, activity: { posts: 0, replies: 0 } };
  globals.__ARX_RUNTIME__ = { VITE_CONVEX_URL: "https://fixture.invalid" };
  try {
    for (const phone of [false, true]) {
      await globals.setMemberViewport(phone);
      const pathFor = (path: string) => applyShellVariantToKnownPath(path, phone ? "mobile" : "standard");
      for (const scenario of ["start", "continue", "discussion", "dismiss", "multiple courses", "preview", "plan", "explicit lesson"]) {
        await test("member home · " + (phone ? "phone" : "desktop") + " · " + scenario, async () => {
          history.replaceState({}, "", pathFor("/c/club/home"));
          const returning = scenario === "continue";
          const hasCourse = scenario !== "discussion" && scenario !== "dismiss";
          const arrival = buildCommunityOnboardingArrival({
            communityName: "Weather Club", tier: "free", agentOn: false, status: "not_started",
            show: !returning, isPreview: scenario === "preview", activeMemberCount: 1,
            introChannelName: "Introductions", activationSequence: 1,
            starterCourse: hasCourse ? { ...course, onlyCourse: scenario !== "multiple courses" } : null,
          });
          if (scenario === "plan") {
            arrival.mode = "active_plan";
            arrival.starting_plan_steps = rankStartingPlanFromText("learn", arrival.starting_points);
          }
          const steps = memberNextSteps({
            courseInProgress: returning ? { moduleId: course.moduleId, course: course.moduleName, lessonNumber: 2, total: 2, lessonTitle: "Sketch it" } : null,
            hasPosted: false, joinedRecently: true, generalChannel: "Introductions", nextEvent: null,
          });
          let finishProgress!: (rows: unknown[]) => void;
          const progress = new Promise(resolve => { finishProgress = resolve; });
          const answers: Record<string, unknown> = {
            getCloudCommunityHomeSnapshot: snapshot, fetchMemberOnboardingArrival: arrival,
            fetchMemberHomeSteps: steps, fetchCommunityNotes: { notes: [], can_manage: false },
            fetchMyLessonProgress: progress,
          };
          let dismissals = 0;
          let courseOnly = false;
          globals.fixtureRequest = (name: string, args: any) => {
            if (name === "dismissMemberOnboardingArrival") dismissals++;
            if (name === "fetchMemberHomeSteps") courseOnly = args.courseOnly;
            return Promise.resolve(answers[name]);
          };
          globals.fixtureWatch = (name: string) => ({
            localQueryResult: () => name === "communityAttention:listMyHomeTags" ? { lines: [], more: null } : undefined,
            onUpdate: () => () => {},
          });
          const destinations: string[] = [];
          const home = buildWebCommunityAgentHomeProps({
            designV1Active: true, activeCommunity: { id: "weather", name: "Weather Club" },
            canonicalSessionUserId: "reader", displayName: () => "Reader",
            activeCommunityAccess: { community_id: "weather", can_read_chat: true },
            selectedActiveCommunitySlug: "club", activeCommunityChannels: [{ name: "Introductions", slug: "intro" }],
            presence: { member_count: 3 }, leavePhoneHome: () => {},
            onSelectCommunityChannel: (channel: any) => destinations.push(channel.slug),
            onSelectCommunityTab: (tab: string) => destinations.push(tab),
            navigateTo: (path: string) => { destinations.push(path); history.pushState({}, "", pathFor(path)); },
          } as any)!;
          if (scenario !== "explicit lesson") {
            flushSync(() => root.render(<WebCommunityHomeSection {...home} session={viewer} ensureSession={ensureSession}
              agentOn={false} kit={{ talking: false, talk: null, onTalkItOver: () => {} }} />));
            await tick();
            assert(courseOnly, "Free Home requested Guide suggestions");
            if (scenario === "dismiss") {
              document.querySelector<HTMLButtonElement>(".kit-honb-dismiss")!.click();
              await tick();
              assert(dismissals === 1 && !document.querySelector(".kit-honb") &&
                !document.body.innerText.includes("Say hello"), "an introduction reappeared after dismissal");
              return;
            }
            const intro = !hasCourse || scenario === "multiple courses";
            const label = intro ? "Say hello in #Introductions" : returning ? "Continue" : "Start Weather";
            const button = [...document.querySelectorAll("button")].find(b => b.getClientRects().length && b.textContent?.includes(label));
            assert(button, label + " was hidden on Home: " + document.body.innerText.slice(0, 260));
            const box = button!.getBoundingClientRect();
            assert(box.left >= -1 && box.right <= innerWidth + 1 && box.bottom < innerHeight, "action outside viewport");
            if (scenario === "start") {
              assert(document.body.innerText.includes("3 members"), "old arrival count replaced live count");
              assert(document.querySelector("details")?.textContent?.includes("#Introductions"), "lost optional discussion");
            }
            button!.click();
            await tick();
            if (scenario === "preview") {
              assert(destinations.length === 0 && document.body.innerText.includes("first unfinished lesson"), "preview navigated");
              return;
            }
            assert(destinations.length === 1, "expected exactly one navigation");
            if (intro) {
              assert(destinations[0] === "intro", "wrong discussion room");
              return;
            }
            assert(destinations[0] === "/c/club/knowledge/clouds", "went to shelf or wrong course: " + destinations[0]);
          } else {
            history.replaceState({}, "", pathFor("/c/club/knowledge/clouds/second"));
          }
          const route = readAppRouteFromLocation();
          const resources = ["first", "second"].map((id, index) => ({
            id, module_id: "clouds", title: index ? "Sketch it" : "Spot a cloud", sort_order: index,
            resource_role: "page", type: "note", body_md: "Lesson content " + id, created_at: "2026-12-01T00:00:00Z",
          }));
          const classroom = { communityId: "weather", communityName: "Weather Club", session: viewer, canManage: false,
            modules: [{ id: "clouds", name: "Weather", module_status: "live", sort_order: 0 }],
            loaded: true, resources, openCourseId: route.communityResourceModuleId, onOpenCourse: () => {}, lessonEditing: {} };
          flushSync(() => root.render(<KitClassroom {...classroom as any} />));
          await tick();
          finishProgress(returning ? [{ resource_id: "first", completed_at: "2026-12-29T12:00:00Z" }] : []);
          await tick();
          const expected = returning || scenario === "explicit lesson" ? "second" : "first";
          assert(document.querySelector(".kit-lesson-body")?.textContent?.includes("Lesson content " + expected),
            "wrong lesson after progress loaded: " + document.body.innerText.slice(0, 260));
          assert(location.pathname === pathFor("/c/club/knowledge/clouds/" + expected), "lesson address " + location.pathname);
        });
      }
      await test("acquisition · " + (phone ? "phone" : "desktop") + " · day-zero membership is not a return visit", async () => {
        const state = {
          communityAnalyticsRange: "7d", communityAnalyticsSeries: { members: [], revenue: [], visits: [] },
          communityAnalyticsSummary: {
            total_members: 2, new_members_window: 1, active_members_window: 1, plans: [],
            retention: {
              sampled_members: 1, milestone_lift: [], saved_revenue: { show: false },
              activation: { cohort_members: 1, activated_members: 0, activation_rate: 0, using_activity_fallback: true },
              by_source: [{ source: "direct", label: "Direct & organic", members: 1, retained_members: 1,
                retention_rate: 1, activation_rate: 0, avg_months_retained: 0 }],
            },
          },
        };
        flushSync(() => root.render(<KitAnalyticsPage state={state as any} actions={{} as any} />));
        await tick();
        const row = document.querySelector<HTMLElement>(".analytics-v1-row")!;
        assert(row.textContent?.includes("Direct & organic") && row.textContent.includes("Active memberships 1 of 1") &&
          row.textContent.includes("0% activated") && !row.textContent.includes("retained"), "ambiguous source status");
        assert(row.scrollWidth <= row.clientWidth + 1 && row.getBoundingClientRect().right <= innerWidth + 1, "source row overflow");
      });
      await test("member returns · " + (phone ? "phone" : "desktop") + " · distinguish pending, missing, measured and unavailable", async () => {
        const html = document.documentElement;
        const layout = html.dataset.layout, theme = html.dataset.theme;
        const empty = { eligible: 0, tracked: 0, returned: 0, participated: 0, visit_rate: null, participation_rate: null };
        const legacy = { ...empty, eligible: 96, participated: 1, participation_rate: 1 / 96 };
        const measured = { eligible: 200, tracked: 25, returned: 0, visit_rate: 0, participated: 10, participation_rate: 0.05, is_capped: true };
        const show = async (returns: unknown) => {
          const state = {
            communityAnalyticsRange: "all", communityAnalyticsSeries: { members: [], revenue: [], visits: [] },
            communityAnalyticsSummary: { total_members: 201, plans: [{ key: "free", name: "Free", members: 201 }], retention: returns && {
              sampled_members: 200, milestone_lift: [], saved_revenue: { show: false },
              activation: { cohort_members: 0, activation_rate: null, median_ttfv_days: null }, by_source: [], returns,
            } },
          };
          flushSync(() => root.render(<div style={{ padding: 16, maxWidth: 820 }}>
            <KitAnalyticsPage state={state as any} actions={{} as any} />
          </div>));
          await tick();
          return document.querySelector<HTMLElement>(".analytics-v1-returns");
        };
        try {
          html.dataset.layout = phone ? "phone" : "desktop";
          html.dataset.theme = phone ? "light" : "dark";
          const pending = await show({ day7: empty, week4: empty });
          assert(pending?.innerText.includes("eight days") && !pending.querySelector("table"), "immature cohort reported a rate");
          const old = await show({ day7: legacy, week4: empty });
          assert(old?.innerText.includes("Not tracked") && old.innerText.includes("1 of 96") &&
            old.innerText.includes("No completed windows") && !old.innerText.includes("0%"), "missing visits reported as zero");
          const data = await show({ day7: measured, week4: { ...legacy, tracked: 4, returned: 1, visit_rate: 0.25 } });
          const cells = [...data!.querySelectorAll("td")].map(cell => cell.innerText.trim().replace(/\s+/g, " "));
          assert(cells.join("|") === "0% 0 of 25|5% 10 of 200|25% 1 of 4|1% 1 of 96" &&
            data!.textContent?.includes("Latest 200"), "wrong sample or denominator " + cells.join("|"));
          data!.querySelector("summary")!.click();
          data!.scrollIntoView({ block: "center" });
          await tick();
          assert(data!.innerText.includes("days 21 through 27") && data!.scrollWidth <= data!.clientWidth + 1 &&
            data!.getBoundingClientRect().right <= innerWidth + 1, "counting details clipped");
          await globals.captureLoadingProofState(phone ? "member-returns-phone" : "member-returns");
          await show(null);
          assert(document.querySelector('[role="status"]')?.textContent?.includes("couldn’t load") &&
            document.querySelector(".analytics-v1-figs"), "partial reporting failure silently hidden");
        } finally {
          if (layout) html.dataset.layout = layout; else delete html.dataset.layout;
          if (theme) html.dataset.theme = theme; else delete html.dataset.theme;
        }
      });
    }

    await test("member returns · slow sign-in cannot replace a newer range or community", async () => {
      const requests: string[] = [];
      globals.fixtureRequest = async (name: string, args: any) => {
        if (name === "fetchCloudCommunityAnalyticsSnapshot") return { summary: {}, series: {} };
        requests.push(args.communityId + "/" + args.range);
        return { range: args.range };
      };
      const initial = { session: viewer, activeCommunityId: "west", communityAnalyticsRange: "30d", ensureSession };
      let finish!: (session: unknown) => void;
      const slow = () => new Promise(resolve => { finish = resolve; });
      const hook = await mountHook(props => {
        const [summary, setCommunityAnalyticsSummary] = React.useState<any>({});
        const [error, setCommunityAnalyticsError] = React.useState<string | null>(null);
        const [busy, setIsLoadingCommunityAnalytics] = React.useState(false);
        const controller = useCommunityAdminController({
          ...props, setCommunityAnalyticsSummary, setCommunityAnalyticsError, setIsLoadingCommunityAnalytics,
          setCommunityAnalyticsSeries: () => {},
        });
        useCommunityAdminAnalyticsLifecycle({
          ...props, ...controller, activePage: "community", communityTab: "analytics", canViewActiveCommunityAnalytics: true,
        });
        return { summary, error, busy };
      }, { ...initial, ensureSession: slow });
      await hook.update({ ...initial, communityAnalyticsRange: "7d" });
      finish(viewer); await tick();
      assert(hook.value.summary.retention?.range === "7d" && requests.join() === "west/7d", "old range replaced the new report");
      await hook.update({ ...initial, ensureSession: slow });
      await hook.update({ ...initial, activeCommunityId: "east", communityAnalyticsRange: "all" });
      finish(viewer); await tick();
      assert(hook.value.summary.retention?.range === "all" && requests.join() === "west/7d,east/all", "previous group returned");
      await hook.update({ ...initial, ensureSession: async () => ({ user: { id: "other" } }) });
      assert(!hook.value.busy && hook.value.error && !hook.value.summary.retention && requests.length === 2, "new account inherited data");
    });

    await test("member directory · an open list follows joins and exits and ignores late rows", async () => {
      history.replaceState({}, "", "/c/club/members");
      const scope = { session: viewer, communityId: "weather" };
      const members = ["Host", "Reader", "Visitor", "Guest"].map((name, i) => ({
        membership_id: i ? String(i) : null, user_id: name, name, role: i ? "member" : "owner", you: i === 1,
      }));
      const replies: Array<(rows: unknown[]) => void> = [];
      globals.fixtureRequest = (name: string) => name === "listCloudCommunityMemberDirectory"
        ? new Promise(resolve => replies.push(resolve)) : Promise.resolve(null);
      async function show(count: number) {
        flushSync(() => root.render(<CommunityChannelSessionContext.Provider value={scope}>
          <CommunityMembersPagePanel communityName="Weather Club" currentUserId="reader" canManageMembers={false}
            presenceSummary={{ member_count: count }} getAvatarColor={() => "#888"} getInitials={s => s[0]} />
        </CommunityChannelSessionContext.Provider>));
        await tick();
        const reply = replies.shift();
        if (!reply) throw new Error("Missing directory refresh for " + count);
        return async () => { reply(members.slice(0, count)); await tick(); };
      }
      await (await show(2))();
      assert(document.body.innerText.includes("Everyone · 2"), "initial count");
      await (await show(3))();
      assert(document.body.innerText.includes("Everyone · 3") && document.body.innerText.includes("Visitor"), "join missing");
      const late = await show(4);
      await (await show(2))();
      await late();
      assert(document.body.innerText.includes("Everyone · 2") && !document.body.innerText.includes("Visitor") &&
        !document.body.innerText.includes("Guest"), "stale rows restored after leaving");
    });

    await test("member count · joins and exits win over a stale heartbeat, isolated by community and account", async () => {
      const counts = new Map<string, number>();
      const events = new Map<string, () => void>();
      let release!: (summary: unknown) => void;
      const heartbeat = new Promise(resolve => { release = resolve; });
      globals.fixtureRequest = (name: string, args: any) => name === "refreshCloudCommunityPresence"
        ? heartbeat : Promise.resolve({ community_id: args.communityId, can_read_chat: true });
      globals.fixtureWatch = (name: string, args: any) => {
        const key = args.authSubject + "/" + args.communityId;
        assert(name === "communityDirectory:getCommunityMemberCount", "unexpected live read");
        return { localQueryResult: () => counts.get(key), onUpdate: (fn: () => void) => {
          events.set(key, fn);
          return () => events.delete(key);
        } };
      };
      const initial = { session: viewer, ensureSession, activeCommunityId: "west", communityOpen: true, resumeEpoch: 0, foregroundEpoch: 0 };
      const hook = await mountHook(useWebActiveCommunityShellController, initial);
      const check = async (key: string, count: number) => {
        counts.set(key, count);
        events.get(key)?.();
        await tick();
        assert(hook.value.activeCommunityPresenceSummary?.member_count === count &&
          hook.value.communitySocialSummary.memberCount === count, "count mismatch for " + key);
      };
      await check("reader/west", 1);
      await check("reader/west", 2);
      release({ member_count: 1, online_count: 1 });
      await tick();
      assert(hook.value.communitySocialSummary.memberCount === 2 && hook.value.communitySocialSummary.onlineCount === 1,
        "a late heartbeat replaced the membership total");
      await check("reader/west", 1);
      await hook.update({ ...initial, activeCommunityId: "east" });
      await check("reader/east", 5);
      await hook.update({ ...initial, session: { user: { id: "other" } } });
      await check("other/west", 9);
      counts.set("reader/west", 15);
      events.get("reader/west")?.();
      await tick();
      assert(hook.value.communitySocialSummary.memberCount === 9, "a different account changed the total");
    });

    await test("web visits · only signed-in foreground entries count, including a retry and an idle return", async () => {
      const beats: string[] = [];
      const preview = readMemberPreviewCommunityId();
      const originalInterval = window.setInterval, originalNow = Date.now;
      const descriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
      let pulse!: () => void;
      let hidden = false, fail = false;
      const visible = async (value: boolean) => {
        hidden = !value;
        document.dispatchEvent(new Event("visibilitychange"));
        await tick();
      };
      globals.fixtureWatch = () => ({ localQueryResult: () => 2, onUpdate: () => () => {} });
      globals.fixtureRequest = async (name: string, args: any) => {
        if (name !== "refreshCloudCommunityPresence") return { community_id: args.communityId, can_read_chat: true };
        if (fail) { fail = false; throw new Error("Offline fixture"); }
        beats.push(args.webVisit ? args.session.user.id + "/" + args.communityId : "-");
        return { member_count: 2 };
      };
      try {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => hidden ? "hidden" : "visible" });
        window.setInterval = ((fn: TimerHandler, ms?: number) => {
          if (ms === COMMUNITY_PRESENCE_HEARTBEAT_INTERVAL_MS) pulse = fn as () => void;
          return originalInterval(fn, ms);
        }) as typeof window.setInterval;
        const initial = { session: viewer, ensureSession, activeCommunityId: "west", communityOpen: true, resumeEpoch: 0 };
        const hook = await mountHook(props => {
          const activity = useWebAppActivityController();
          return useWebActiveCommunityShellController({ ...props, foregroundEpoch: activity.foregroundEpoch,
            resumeEpoch: props.resumeEpoch + activity.resumeEpoch });
        }, { ...initial, communityOpen: false });
        await hook.update(initial);
        pulse(); await tick();
        await hook.update({ ...initial, resumeEpoch: 1 });
        assert(beats.join() === "-,reader/west,-,-", "passive refresh counted " + beats);
        await visible(false);
        pulse(); await tick();
        assert(beats.length === 4, "hidden tab sent a heartbeat");
        await visible(true);
        assert(beats.at(-1) === "reader/west", "foreground return lost");
        writeMemberPreview("west", true);
        await visible(false);
        await visible(true);
        assert(beats.at(-1) === "-", "preview counted");
        writeMemberPreview(null, false);
        fail = true;
        await visible(false);
        await visible(true);
        pulse(); await tick();
        assert(beats.at(-1) === "reader/west", "failed delivery lost the visit");
        pulse(); await tick();
        assert(beats.at(-1) === "-", "visit replayed on ordinary renewal");
        Date.now = () => originalNow() + 4 * 60_000;
        pulse(); await tick();
        window.dispatchEvent(new Event("pointerdown"));
        await tick();
        assert(beats.at(-1) === "reader/west", "idle return lost");
        const count = beats.length;
        const other = { user: { id: "other" } };
        await hook.update({ ...initial, ensureSession: async () => other });
        assert(beats.length === count, "stale session created another account's visit");
        await hook.update({ ...initial, session: other, activeCommunityId: "east" });
        assert(beats.at(-1) === "other/east", "wrong account or community");
        await hook.update({ ...initial, session: null });
        await visible(false);
        await visible(true);
        assert(beats.length === count + 1, "sign-out left visit listeners behind");
      } finally {
        window.setInterval = originalInterval;
        Date.now = originalNow;
        writeMemberPreview(preview, Boolean(preview));
        if (descriptor) Object.defineProperty(document, "visibilityState", descriptor);
        else Reflect.deleteProperty(document, "visibilityState");
      }
    });
  } finally {
    await globals.setMemberViewport(false);
    history.replaceState({}, "", original);
    Object.assign(globals, { fixtureRequest, fixtureWatch, __ARX_RUNTIME__ });
  }
}
