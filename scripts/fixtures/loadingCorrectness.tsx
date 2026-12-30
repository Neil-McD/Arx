import { connect } from "../../packages/app-sdk/src/browser";
import { rememberAuthorization } from "../../shared/publicPlanJoin";
import { OAUTH_JOIN_RETURN_STORAGE_KEY } from "../../shared/webAppRouteState";
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { WebCommunitySettingsSection } from "../../apps/web/src/components/WebCommunitySettingsSection";
import { useWebCommunitySettingsController } from "../../apps/web/src/controllers/useWebCommunitySettingsController";
import { useWebCommunitySettingsUiController } from "../../apps/web/src/controllers/useWebCommunitySettingsUiController";
import { useWebCommunityAdminUiController } from "../../apps/web/src/controllers/useWebCommunityAdminUiController";
import { buildWebCommunitySettingsProjectionBindings } from "../../apps/web/src/controllers/buildWebCommunitySettingsBindings";
import { WebOnboardingPage } from "../../apps/web/src/components/WebOnboardingPage";
import { WebPlatformBridgePage } from "../../apps/web/src/components/WebPlatformBridgePage";
import { useWebAccountSetupSurfaceController } from "../../apps/web/src/controllers/useWebAccountSetupSurfaceController";
import { useWebOnboardingProfileController } from "../../apps/web/src/controllers/useWebOnboardingProfileController";
import { useWebPendingAuthIntentController } from "../../apps/web/src/controllers/useWebPendingAuthIntentController";
import { useWebCommunityUiController } from "../../apps/web/src/controllers/useWebCommunityUiController";
import { useWebBuilderPurchaseFlowController } from "../../apps/web/src/controllers/useWebBuilderSetupFlowController";
import { useWebRouteAccessBoundaryController } from "../../apps/web/src/controllers/useWebRouteAccessBoundaryController";
import { useWebShellNavigationController } from "../../apps/web/src/controllers/useWebShellNavigationController";
import { useWebCommunityAccessController } from "../../shared/useWebCommunityAccessController";
import { consumeAuthResumeStateIfCurrent, readAuthResumeState, storeAuthResumeState } from "../../shared/authResumeState";
import { buildAccountSetupStatus } from "../../shared/accountSetup";
import { KitStartCommunity } from "../../apps/web/src/v1/KitStartCommunity";
import type { CommunityLaunchOffer } from "../../shared/createCommunityIntent";
import { WebCommunityLaunchStep } from "../../apps/web/src/components/WebCommunityLaunchStep";
import { WebCommunityLandingPage } from "../../apps/web/src/components/WebCommunityLandingPage";
import { MemberBillingRow } from "../../apps/web/src/components/MemberBillingSettings";
import type { MemberSubscription } from "../../shared/memberBilling";
import { WebCommunityRail } from "../../apps/web/src/components/WebCommunityRail";
import { useWebCommunityNavigationActions } from "../../apps/web/src/controllers/useWebCommunityNavigationActions";
import { useWebCommunityRouteController } from "../../apps/web/src/controllers/useWebCommunityRouteController";
import { useWebProfileSettingsUiController } from "../../apps/web/src/controllers/useWebProfileSettingsUiController";
import { useWebFounderBillingController } from "../../apps/web/src/controllers/useWebFounderBillingController";
import { useCommunityEventsController } from "../../shared/useCommunityEventsController";
import { useWebCommunityContentController } from "../../apps/web/src/controllers/useWebCommunityContentController";
import { UserAvatar } from "../../shared/UserAvatar";
import { useCommunityAdminController } from "../../shared/useCommunityAdminController";
import { WebProfileSettingsSection } from "../../apps/web/src/components/WebProfileSettingsSection";
import { SettingsPageHead, SettingsSaveStatus } from "../../apps/web/src/components/SettingsRows";
import { WebCommunityEventsSection } from "../../apps/web/src/components/WebCommunityEventsSection";
import type { CommunityEvent } from "../../apps/web/src/components/communityEventsContracts";
import { dispatchCommunityResourcesMutated } from "../../shared/communityResourceMutationEvents";
import { useCommunityEventClock } from "../../shared/useCommunityEventClock";
import "../../apps/web/src/index.css";

const root = createRoot(document.getElementById("root")!);
const tick = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
const assert = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};
function deferred<T = any>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const session = (id: string) => ({ user: { id } });
const profile = {
  display_name: "Ada",
  handle: "ada",
  bio: "Original bio",
  avatar_url: null,
  social_links: { youtube: "", x: "", instagram: "" },
};
let pending: Array<ReturnType<typeof deferred> & { kind: string; args: any }> =
  [];
let fixturePlanSettings: { can_sync: boolean; tiers: never[]; whop_environment: string | null } | null = null;
(window as any).fixtureRequest = (kind: string, args: any) => {
  if (kind === "fetchCloudCommunityPlanSettings") return Promise.resolve(fixturePlanSettings);
  if (kind === "fetchCloudCommunityPods") return Promise.resolve({ pods: [] });
  if (kind === "prepareCloudCommunityBrandingField") return Promise.resolve({ url: null, storageId: null });
  const request = { ...deferred(), kind, args };
  pending.push(request);
  return request.promise;
};

async function mountHook(
  useHook: (props: any) => any,
  initial: any,
  render?: (value: any) => React.ReactNode,
) {
  let value: any;
  const Component = (props: any) => {
    value = useHook(props);
    return render?.(value) ?? null;
  };
  const update = async (props: any) => {
    flushSync(() => root.render(<Component {...props} />));
    await tick();
  };
  await update(initial);
  return {
    get value() {
      return value;
    },
    update,
  };
}

const eventRange = {
  startIso: new Date(2026, 8, 1).toISOString(),
  endIso: new Date(2026, 9, 1).toISOString(),
};

const agendaNow = new Date(2026, 8, 20, 12).getTime();
const agendaEvent = (id: string, day: number, hour = 14): CommunityEvent => {
  const start = new Date(2026, 8, day, hour).toISOString();
  const end = new Date(2026, 8, day, hour + 1).toISOString();
  return {
    id, parent_event_id: id, community_id: "preview", title: id, status: "live", description_md: "Building and monetizing agents",
    starts_at: start, ends_at: end, starts_at_zoned: start, ends_at_zoned: end,
    series_starts_at: start, series_ends_at: end, created_at: start, updated_at: start,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, visibility: "members",
    recurrence_frequency: "none", recurrence_interval: 1, recurrence_until: null, is_recurring_instance: false,
    url: "https://example.test/call", location_type: "online", location_label: "Online community call",
  };
};
const agendaRows = [
  ...Array.from({ length: 12 }, (_, i) => agendaEvent(`Community call ${i + 1}`, i + 1)),
  agendaEvent("Morning workshop", 20, 9),
  agendaEvent("Builder Q&A", 20, 12),
  agendaEvent("Community showcase", 20, 16),
  agendaEvent("Weekly community call", 25),
];
function AgendaFixture(props: { rows?: CommunityEvent[]; loading?: boolean; error?: string | null }) {
  const [month, setMonth] = useState(new Date(2026, 8, 1).toISOString());
  return <div style={{ height: 620, width: 900, maxWidth: "100%", display: "flex", flexDirection: "column", margin: "0 auto", background: "var(--bg-panel)" }}>
    {/* Same scroll host as WebCommunitySecondaryPanels.renderCenteredPane. */}
    <div className="community-tab-scroll"><div className="web-community-centered-pane">
    <WebCommunityEventsSection {...{
        capabilities: { hasActiveCommunity: true, activeCommunityName: "Preview community", canManageEvents: true },
        state: { events: props.rows ?? agendaRows, visibleMonthIso: month, isLoadingEvents: props.loading ?? false, hasLoadedVisibleRange: !props.loading, eventsError: props.error ?? null },
        actions: { setVisibleMonthIso: setMonth, getVisibleRange: () => eventRange, reloadEvents: async () => {}, saveEvent: async () => false, cancelEvent: async () => false },
    }} />
    </div></div>
  </div>;
}
(window as any).showEventsAgendaVisual = () => {
  const busy = new URLSearchParams(window.location.search).get("events-preview") === "busy";
  Date.now = () => busy ? agendaNow : new Date(2026, 8, 5, 12).getTime();
  flushSync(() => root.render(<AgendaFixture rows={busy ? agendaRows : [4, 11, 18, 25].map((day) => agendaEvent("Weekly community call " + day, day))} />));
};
function useEventsHarness(props: any) {
  const [rows, setRows] = useState<any[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return {
    rows,
    loaded,
    loading,
    error,
    ...useCommunityEventsController({
      ...props,
      setCommunityEvents: (next: any) => {
        setRows(next);
        setLoaded(true);
      },
      setIsLoadingCommunityEvents: setLoading,
      setCommunityEventsError: setError,
    }),
  };
}
function renderEvents(value: any) {
  return (
    <WebCommunityEventsSection
      capabilities={{
        hasActiveCommunity: true,
        activeCommunityName: "Test",
        canManageEvents: false,
      }}
      state={{
        events: value.rows,
        hasLoadedVisibleRange: value.loaded,
        isLoadingEvents: value.loading,
        eventsError: value.error,
        visibleMonthIso: value.eventsVisibleMonthIso ?? eventRange.startIso,
      }}
      actions={{
        setVisibleMonthIso: () => {},
        getVisibleRange: () => value.eventsVisibleRange ?? eventRange,
        reloadEvents: value.reloadActiveEvents ?? ((range) =>
          value.loadCommunityEvents("c", session("a"), range)),
        saveEvent: async () => false,
        cancelEvent: async () => false,
      }}
    />
  );
}

function useWebEventsHarness(props: any) {
  const content = useWebCommunityContentController({
    ...props,
    // Isolate explicit Retry from automatic tab-entry reads, retaining the real
    // production content controller, cache and rendered Events section.
    activePage: "community",
    communityTab: "chat",
    getSession: () => props.session,
  });
  return {
    ...content,
    rows: content.events,
    loaded: content.hasLoadedVisibleEventsRange,
    loading: content.isLoadingEvents,
    error: content.eventsError,
  };
}

const courseFixture = { id: "course", name: "Test course", module_status: "draft", description_md: "Course description", banner_url: null, banner_focus_x: 0.5, banner_focus_y: 0.5, banner_zoom: 1, sort_order: 0 };
const lessonFixture = { id: "lesson", module_id: "course", type: "post", resource_role: "page", resource_status: "published", title: "Test lesson", body_md: "Original lesson", body_chars: 15, url: null, pinned: false, sort_order: 0, created_at: new Date().toISOString() };
function useResourcesHarness(props: any) {
  const content = useWebCommunityContentController({ ...props, activePage: "community", communityTab: "resources", getSession: () => props.session });
  const [selected, setSelected] = useState<string | null>(null);
  return { ...content, selected, setSelected };
}
function renderProfile(value: any) {
  const isInitialLoad = Boolean(!value.cloudProfile && (value.ui.profileLoadStatus === "idle" || value.ui.profileLoadStatus === "loading"));
  return (
    <main className="settings-panel" style={{ padding: 40 }}>
      <SettingsPageHead
        title="Profile"
        status={
          <SettingsSaveStatus
            loading={isInitialLoad}
            saving={value.ui.isSavingProfile}
            dirty={value.ui.profileNeedsSave}
            error={value.ui.profileSaveError ?? (value.ui.profileLoadStatus === "error" ? "Couldn't load your profile" : null)}
          />
        }
      />
      <WebProfileSettingsSection
        {...value.ui}
        session={session("a")}
        cloudProfile={value.cloudProfile}
        handleProfileAvatarDrop={() => {}}
        handleProfileAvatarUpload={() => {}}
        getInitials={() => "AD"}
        onRemoveProfileAvatar={() => {}}
        saveProfileToCloud={value.admin.saveProfileToCloud}
      />
    </main>
  );
}

function useProfileHarness(props: any) {
  const [cloudProfile, setCloudProfile] = useState<any>({
    ...profile,
    user_id: "a",
  });
  const [profiles, setProfilesByUserId] = useState({});
  const ui = useWebProfileSettingsUiController({
    profileStorageUserId: props.session?.user.id ?? null,
    initialProfileDraft: { name: "", handle: "", bio: "" },
    session: props.session,
    cloudProfile,
  });
  const admin = useCommunityAdminController({
    ...ui,
    ...props,
    activeCommunityId: "c",
    setCloudProfile,
    setProfilesByUserId,
    getProfileSaveSession: () => props.session,
    profileSaveFailureMessage: "Save failed",
  } as any);
  return { ui, admin, cloudProfile, profiles };
}

function FounderSettingsFixture({ pane, connected = true }: { pane: "community" | "plans"; connected?: boolean }) {
  const settingsUi = useWebCommunitySettingsUiController();
  const adminUi = useWebCommunityAdminUiController();
  const owner = session("owner");
  const settingsController = useWebCommunitySettingsController({
    activeCommunityId: "pilot", session: owner, settingsUi, adminUi,
    ensureSession: async () => owner, setCommunities: () => {}, onCommunityIdentityChanged: () => {},
  } as any);
  useEffect(() => {
    settingsUi.applyCommunitySettingsSnapshot({
      communityId: "pilot", settingsRevision: 7, name: "Night Swim", slug: "night-swim", visibility: "unlisted",
      about: "Weekly swims", oneLiner: "After dark", pricing: { mode: connected ? "monthly" : "free", monthly: connected ? "29.5" : "", annual: "" },
      avatarUrl: null, avatarStorageId: null, bannerUrl: null, bannerStorageId: null,
      avatarFocusX: 0.5, avatarFocusY: 0.5, avatarZoom: 1, bannerFocusX: 0.5, bannerFocusY: 0.5, bannerZoom: 1,
    } as any);
  }, []);
  const { settingsState, settingsActions } = buildWebCommunitySettingsProjectionBindings({
    administration: { adminUi, settingsUi, analytics: {}, agentConfigUi: {} }, settingsController, imageUpload: {},
  } as any);
  const props = {
    activeCommunity: { id: "pilot", slug: "night-swim", name: "Night Swim" }, activePane: pane,
    hasSession: true, session: owner, ensureSession: async () => owner, onSelectPane: () => {},
    communitySettingsLayer: "owner", canManageCommunitySettings: true, canManageMembersActiveCommunity: true,
    canViewActiveCommunitySettings: true, isResolvingCommunityAccess: false,
    accountCommerceStatus: { platform_fee_bps: 290, stripe_connect: {
      status: connected ? "ready" : "not_connected", country: connected ? "US" : null, account_id: connected ? "acct_pilot" : null,
      can_connect_existing_stripe: !connected, can_receive_community_revenue: connected,
    } },
    state: settingsState, actions: { ...settingsActions, communityInitials: () => "NS" },
    startStripeConnectOnboarding: (args: any) => (window as any).fixtureRequest("startStripe", args),
  };
  return <div style={{ width: document.documentElement.dataset.layout === "phone" ? 350 : 690, padding: 16 }}><WebCommunitySettingsSection {...props as any} /></div>;
}

(window as any).runLoadingProof = async (baseline = false) => {
  const results: Array<{ name: string; error?: string }> = [];
  async function test(name: string, run: () => Promise<void>) {
    pending = [];
    fixturePlanSettings = null;
    try {
      await run();
      results.push({ name });
    } catch (error) {
      results.push({ name, error: String(error) });
    } finally {
      flushSync(() => root.render(null));
      await tick();
    }
  }
  if (!baseline) {
    const { proveMemberJourney } = await import("./memberJourney");
    await proveMemberJourney({ root, test, tick, assert, mountHook });
    const founderDraft = {
      name: "Porch Notes", slug: "porch-notes", slug_edited: true, visibility: "unlisted" as const,
      one_liner: "Grow together", launch: { about: "Herbs", listed: false, monthlyCents: null, instantJoin: true },
    };
    const start = () => storeAuthResumeState({ intent: { reason: "create_community", payload: { draft: founderDraft } } });
    for (const scenario of ["profile", "existing", "switch", "superseded"]) {
      await test("founder sign-in · " + scenario, async () => {
        start();
        let opens = 0;
        const warnings: string[] = [];
        const initial = { user: session("founder"), ready: false, complete: false, page: "landing" };
        const hook = await mountHook(({ user, ready, complete, page }) => {
          const setup = { session: user, isAccountSetupResolved: ready, isAccountSetupComplete: complete };
          const ui = useWebCommunityUiController({
            ...setup, onAccountSetupUnavailable: () => warnings.push("early"), onAccountSetupRequired: () => warnings.push("incomplete"),
          } as any);
          const modal = ui.modalHostProps.createModal;
          const { openCommunityPurchaseFlow } = useWebBuilderPurchaseFlowController({
            ...setup, sessionUserId: user.user.id, isAuthBootstrapComplete: true, pendingSubscriptionId: null,
            requiredSubscriptionId: ui.requiredFounderSubscriptionId, isCreateModalOpen: modal.isOpen,
            openCreateCommunityModal: ui.openCreateCommunityModal, openRequiredCreateCommunityModal: ui.openRequiredCreateCommunityModal,
            closeRequiredCreateCommunityModal: ui.closeRequiredCreateCommunityModal,
          });
          const pendingIntent = useWebPendingAuthIntentController({
            session: user, isCreateModalOpen: modal.isOpen, canOpenCreateCommunity: ready && complete && page === "discover",
            openCreateCommunity: draft => { opens++; openCommunityPurchaseFlow(draft); },
            routeTryPolynetFree: async () => "entered",
          });
          return { modal, ...pendingIntent };
        }, initial);
        try {
          await hook.value.resumePendingAuthIntent();
          await tick();
          assert(!!readAuthResumeState() && !opens && !warnings.length, "consumed before profile hydration");
          if (scenario === "profile") {
            await hook.update({ ...initial, page: "onboarding", ready: true });
            assert(!opens && readAuthResumeState()?.subject === "founder", "lost the draft during setup");
            await hook.value.resumePendingAuthIntent();
          }
          if (scenario === "superseded") storeAuthResumeState({ intent: { reason: "try_polynet_free", payload: {} } });
          const next = { user: scenario === "switch" ? session("second") : initial.user, ready: true, complete: true, page: "discover" };
          await hook.update(next);
          if (scenario === "switch" || scenario === "superseded") {
            assert(!opens && !hook.value.modal.isOpen, "stale draft opened");
            if (scenario === "superseded") assert(readAuthResumeState()?.intent.reason === "try_polynet_free", "erased new intent");
            else assert(!readAuthResumeState(), "draft retained across account switch");
            return;
          }
          const modal = hook.value.modal;
          assert(modal.isOpen && opens === 1 && !warnings.length && !readAuthResumeState(), "create did not open exactly once");
          assert(modal.createCommunityName === founderDraft.name && modal.createCommunitySlug === founderDraft.slug &&
            modal.createCommunityOneLiner === founderDraft.one_liner && modal.initialLaunch.instantJoin, "founder draft was lost");
          modal.onClose();
          await hook.update(next);
          assert(!hook.value.modal.isOpen && opens === 1, "closed dialog reopened");
        } finally {
          const left = readAuthResumeState();
          if (left) consumeAuthResumeStateIfCurrent(left);
        }
      });
    }
    await test("Settings Back uses the renamed community ID and keeps the open lesson", async () => {
      const before = location.href;
      const noop = () => {};
      const selections: any[] = [];
      try {
        history.replaceState(null, "", "/c/porch-notes/knowledge/herbs/basil");
        const props = {
          session: session("host"), publicRoute: { kind: "app" }, activePage: "community", shellVariant: "standard",
          selectedActiveCommunityId: "notes-id", selectedActiveCommunitySlug: "porch-notes", communityTab: "resources",
          communityResourceModuleId: "herbs", resolveKnownCommunitySlugById: () => "porch-notes",
          setActivePage: noop, setActiveView: noop, setSettingsPage: noop, setMobileSettingsView: noop, setShellVariant: noop,
          setPublicRoute: noop, setCommunityResourceModuleId: noop, setCommunityPodSlug: noop, setCommunitySettingsPane: noop,
          applyCommunityShellState: (value: any) => selections.push(value),
        };
        const hook = await mountHook(useWebShellNavigationController, props);
        hook.value.pushNavSnapshot();
        await hook.update({ ...props, communityTab: "settings", selectedActiveCommunitySlug: "herb-notes",
          resolveKnownCommunitySlugById: (id: string) => id === "notes-id" ? "herb-notes" : null });
        assert(hook.value.goBack({ skipSettings: true }), "no return address");
        await tick();
        assert(location.pathname === "/c/herb-notes/knowledge/herbs/basil" && selections.at(-1)?.communitySlug === "herb-notes",
          "Back lost the lesson or reopened the old group: " + location.pathname);
      } finally { history.replaceState(null, "", before); }
    });
    for (const scenario of ["alias", "denied", "missing", "switched"]) {
      await test("community reload · " + scenario, async () => {
        const before = location.href;
        const noop = () => {};
        const visits: string[] = [];
        const ensureSession = async (s: any) => s;
        const user = session("host");
        const path = "/m/c/porch-notes/chat/general/t1?ref=porch-notes#message";
        try {
          history.replaceState(null, "", path);
          const hook = await mountHook(({ slug }) => {
            const [communities, setCommunities] = useState<any[]>([]);
            const { loadCommunities } = useWebCommunityAccessController({
              activeCommunitySlug: slug, preserveRequestedCommunity: true, setCommunities, toCanonicalCommunityVisibility: () => "unlisted",
              setIsLoadingCommunities: noop, setHasResolvedCommunities: noop, setProfilesByUserId: noop,
              applyCommunityShellState: state => visits.push("fallback:" + state.communitySlug),
            });
            return useWebRouteAccessBoundaryController({
              publicRoute: { kind: "app" }, activePage: "community", activeCommunitySlug: slug, pathname: location.pathname,
              authState: "signed_in", session: user, isAuthBootstrapComplete: true, communities, accountSetupAccessState: "allowed",
              ensureSession, loadCommunities, resolveAndEnterMemberDestination: async () => false,
              navigateTo: (target, opts) => visits.push(opts?.replace ? target : "push:" + target),
            });
          }, { slug: "porch-notes" });
          const access = pending.shift()!;
          assert(access?.kind === "fetchCloudMyCommunityAccessBySlug" && access.args.communitySlug === "porch-notes", "wrong access request");
          if (scenario === "switched") await hook.update({ slug: "elsewhere" });
          access.resolve({ community_id: "notes-id", can_enter_community: scenario !== "denied", is_owner: false });
          await tick();
          if (scenario === "switched") {
            assert(!visits.length && pending[0]?.args.communitySlug === "elsewhere", "old lookup redirected new page");
            return;
          }
          if (scenario === "denied") {
            assert(visits.join() === "/c/porch-notes" && !pending.length, "bypassed join gate");
            return;
          }
          const list = pending.shift()!;
          assert(list?.kind === "listCloudCommunityMembershipRows", "missing membership refresh");
          list.resolve([{ communities: { id: "other", slug: "unrelated" } },
            ...(scenario === "missing" ? [] : [{ communities: { id: "notes-id", slug: "herb-notes" } }])]);
          await tick();
          if (scenario === "missing") assert(!visits.length && hook.value.communityResolutionError, "no recovery when membership was missing");
          else assert(visits.join() === path.replace("/c/porch-notes/", "/c/herb-notes/"), "wrong alias destination " + visits.join());
        } finally { history.replaceState(null, "", before); }
      });
    }
    const bill: MemberSubscription = {
      id: "b1", updatedAt: 7, communityId: "c1", channelId: null, title: "Book club",
      amount: 4800, decimals: 2, currency: "usd", period: "annual", periodEnd: new Date(2031, 6, 17, 12).getTime(),
      status: "active", cancellation: null,
    };
    const render = (row: MemberSubscription) => <div className="settings-page-v1">
      <MemberBillingRow session={session("payer")} bill={row} key={row.updatedAt} />
    </div>;
    const button = (label: string) => [...document.querySelectorAll("button")].find(item => item.textContent === label);
    const click = async (label: string) => {
      const target = button(label);
      assert(target && !target.disabled, "missing enabled " + label);
      target!.click();
      await tick();
    };
    const setInput = async (id: string, value: string) => {
      const input = document.getElementById(id) as HTMLInputElement;
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await tick();
      input.blur();
      await tick();
    };
    const writes = () => pending.filter(item => item.kind === "saveCloudCommunitySettings");
    for (const mode of ["sandbox", "live", null]) {
      await test("founder · Whop credentials · " + (mode ?? "unavailable"), async () => {
        fixturePlanSettings = { can_sync: true, tiers: [], whop_environment: mode };
        flushSync(() => root.render(<FounderSettingsFixture pane="plans" />));
        await tick();
        await click("Add plan");
        const select = document.getElementById("plan-checkout") as HTMLSelectElement;
        const option = select.querySelector<HTMLOptionElement>('option[value="whop"]')!;
        assert(option.textContent === "Whop " + (mode ?? "unavailable"), "wrong environment in provider picker");
        assert(option.disabled === !mode, "wrong Whop availability");
        if (!mode) {
          assert(!document.getElementById("plan-key"), "credential field shown without an environment");
          return;
        }
        const choose = async (provider: string) => {
          select.value = provider;
          select.dispatchEvent(new Event("change", { bubbles: true }));
          await tick();
        };
        await choose("whop");
        assert(document.body.innerText.includes(mode === "sandbox" ? "Only test memberships" : "real access"),
          "missing import scope before key entry");
        assert((document.getElementById("plan-key") as HTMLInputElement).type === "password", "unmasked key");
        await setInput("plan-key", "fixture-only");
        await setInput("plan-offer", "plan_Example");
        await choose("stripe");
        for (const id of ["plan-key", "plan-offer"]) {
          assert(!(document.getElementById(id) as HTMLInputElement).value, "provider switch carried " + id);
        }
        assert(!pending.some(item => item.kind === "connectBillingSource"), "switching providers submitted the draft");
      });
    }
    await test("founder · changing address requires a click and other autosaves retain the current address", async () => {
      flushSync(() => root.render(<FounderSettingsFixture pane="community" />));
      await tick();
      await setInput("settings-community-slug", "xx");
      assert(button("Change address")?.disabled, "invalid address could be saved");
      await setInput("settings-community-slug", "pond-swim");
      assert(!writes().length && document.body.textContent?.includes("Old links will still work"), "address was saved on blur");
      await click("Cancel");
      assert(!writes().length && !button("Change address"), "address cancellation wrote settings");
      await setInput("settings-community-slug", "new-swim");
      assert(document.querySelector(".settings-v1-status")?.textContent === "Unsaved", "unconfirmed rename claimed it was saved");
      await (window as any).captureLoadingProofState("address-draft");
      await setInput("settings-community-name", "Night swimmers");
      assert(writes().length === 1 && writes()[0].args.slug === "night-swim", "name autosave included unconfirmed address");
      const saveResult = (slug: string, revision: number) => ({
        name: "Night swimmers", slug, community_id: "pilot", visibility: "unlisted", settings_revision: revision,
        pricing: { mode: "monthly", monthly_amount_base_units: 2950, annual_amount_base_units: null },
      });
      writes()[0].resolve(saveResult("night-swim", 8));
      await tick();
      await click("Change address");
      assert(writes().length === 2 && writes()[1].args.slug === "new-swim" && writes()[1].args.expectedSettingsRevision === 8 &&
        writes()[1].args.monthlyAmountBaseUnits === 2950, "address save lost latest price or revision");
      writes()[1].resolve(saveResult("new-swim", 9));
      await tick();
      assert(!button("Change address") && document.body.textContent?.includes("/c/new-swim"), "address did not settle");
    });
    await test("founder · a long invitation and payment warning fit the phone layout", async () => {
      const html = document.documentElement;
      const previous = html.dataset.layout;
      html.dataset.layout = "phone";
      try {
        const fits = () => {
          for (const row of document.querySelectorAll(".settings-v1-row")) {
            assert(row.scrollWidth <= row.clientWidth + 1, "row wider than phone: " + row.textContent);
          }
        };
        flushSync(() => root.render(<FounderSettingsFixture pane="community" />));
        await tick();
        await setInput("settings-community-slug", "a".repeat(32));
        fits();
        await (window as any).captureLoadingProofState("address-phone");
        flushSync(() => root.render(<FounderSettingsFixture key="payments" pane="plans" connected={false} />));
        await tick();
        const country = document.getElementById("stripe-country") as HTMLSelectElement;
        country.value = "KW";
        country.dispatchEvent(new Event("change", { bubbles: true }));
        await tick();
        fits();
        await (window as any).captureLoadingProofState("payout-phone");
      } finally {
        if (previous) html.dataset.layout = previous;
        else delete html.dataset.layout;
      }
    });
    await test("founder · invalid prices do not mutate, a failed save waits for an explicit retry", async () => {
      flushSync(() => root.render(<FounderSettingsFixture pane="plans" />));
      await tick();
      await setInput("pricing-monthly", "-29");
      assert(!writes().length && document.body.textContent?.includes("decimal places"), "malformed price saved or unexplained");
      await setInput("pricing-monthly", "29.99");
      assert(writes().length === 1 && writes()[0].args.monthlyAmountBaseUnits === 2999, "valid cents were changed");
      writes()[0].reject(new Error("offline"));
      await tick();
      await tick();
      assert(writes().length === 1 && button("Retry save"), "automatic retry loop after failure");
      await click("Retry save");
      assert(writes().length === 2 && writes()[1].args.monthlyAmountBaseUnits === 2999, "price retry changed the offer");
    });
    await test("founder · payout-only business country explains the limit before launching Stripe", async () => {
      flushSync(() => root.render(<FounderSettingsFixture pane="plans" connected={false} />));
      await tick();
      const country = document.getElementById("stripe-country") as HTMLSelectElement;
      const choose = async (code: string) => {
        country.value = code;
        country.dispatchEvent(new Event("change", { bubbles: true }));
        await tick();
      };
      await choose("KW");
      assert(button("Create new payout account")?.disabled && document.body.textContent?.includes("Kuwait"), "payout-only account could be created");
      assert(button("Connect existing Stripe")?.disabled === false && !pending.length, "existing account was blocked or Stripe opened");
      await (window as any).captureLoadingProofState("payout-country");
      await choose("US");
      await click("Create new payout account");
      assert(pending.length === 1 && pending[0].kind === "startStripe" && pending[0].args.country === "US", "eligible account creation failed");
    });
    await test("member billing · annual stop requires one explicit confirmation and keeps the recorded term", async () => {
      const page = await mountHook(props => props, bill, render);
      assert(document.body.textContent?.includes("/year"), "annual price was lost");
      await click("Stop renewing");
      assert(!pending.length && document.body.textContent?.includes("2031"), "no term or canceled without asking");
      await click("Keep renewal");
      assert(!pending.length, "backing out sent a cancellation");
      await click("Stop renewing");
      await click("Confirm cancellation");
      assert(pending.length === 1 && pending[0].kind === "leaveCloudCommunity" && pending[0].args.expectedBilling.id === "b1"
        && pending[0].args.expectedBilling.updatedAt === 7 && button("Sending…")?.disabled, "wrong or repeatable cancellation");
      pending[0].resolve({ ok: true, access_until: new Date(bill.periodEnd!).toISOString() });
      await tick();
      await page.update({ ...bill, updatedAt: 8, cancellation: "pending" });
      assert(!button("Stop renewing") && document.body.textContent?.includes("Waiting for Stripe"), "request treated as confirmed");
      await page.update({ ...bill, updatedAt: 9, cancellation: "confirmed" });
      assert(!button("Stop renewing") && document.body.textContent?.includes("Renewal stopped") && document.body.textContent?.includes("2031"), "term missing after confirmation");
      await page.update({ ...bill, updatedAt: 10, cancellation: "failed" });
      assert(button("Retry cancellation"), "failed cancellation cannot be retried");
    });
    await test("member billing · a hold offers only a confirmed stop and never promises access", async () => {
      const hold: MemberSubscription = { ...bill, status: "payment_hold" };
      const page = await mountHook(props => props, hold, render);
      const limited = () => assert(!button("Fix payment") && !button("Manage payment") && !button("Check status")
        && !document.body.textContent?.includes("2031"), "held payment offered recovery or promised access");
      limited();
      assert(document.body.textContent?.includes("may still renew"), "renewal risk was hidden");
      await click("Stop renewing");
      assert(!pending.length && document.body.textContent?.includes("stay on hold"), "did not explain the hold");
      await click("Confirm cancellation");
      assert(pending.length === 1 && pending[0].kind === "leaveCloudCommunity" && pending[0].args.expectedBilling.id === bill.id,
        "wrong cancellation target");
      pending[0].resolve({ ok: true, access_until: null });
      await tick();
      await page.update({ ...hold, updatedAt: 8, cancellation: "pending" });
      limited();
      assert(!button("Stop renewing") && document.body.textContent?.includes("Waiting for Stripe"), "unconfirmed stop");
      await page.update({ ...hold, updatedAt: 9, cancellation: "failed" });
      limited();
      assert(button("Retry cancellation"), "cannot retry");
      await page.update({ ...hold, updatedAt: 10, cancellation: "confirmed" });
      limited();
      assert(!button("Stop renewing") && document.body.textContent?.includes("Renewal stopped"), "missing confirmation");
    });
    await test("member billing · refund, access and renewal are independent through confirmation", async () => {
      const refund = { ...bill, status: "payment_hold", fullRefundAt: new Date(2026, 11, 29, 12).getTime() };
      const page = await mountHook(props => props, refund, render);
      const text = () => document.body.innerText;
      assert(text().includes("full refund") && text().includes("access from this payment ended") &&
        text().includes("may charge again") && !text().includes("2031"), "refund implied cancellation or promised a term");
      await click("Stop renewing");
      assert(text().includes("won’t issue another refund"), "stop could be mistaken for another refund");
      await click("Keep renewal");
      assert(!pending.length && text().includes("may charge again"), "keeping renewal changed billing");
      await click("Stop renewing");
      await click("Confirm cancellation");
      assert(pending.length === 1 && pending[0].kind === "leaveCloudCommunity", "a member used a seller operation");
      pending[0].resolve({ ok: true, access_until: null });
      await tick();
      assert(!button("Stop renewing") && text().includes("Waiting for Stripe") && !text().includes("Renewal stopped"), "false stop confirmation");
      await page.update({ ...refund, updatedAt: 8, cancellation: "confirmed" });
      assert(text().includes("Renewal stopped") && !text().includes("Waiting") && !document.querySelector("button"), "receipt was actionable");
    });
    await test("seller Settings · refund only or an explicitly confirmed stop of one verified renewal", async () => {
      const globals = window as any;
      const runtime = globals.__ARX_RUNTIME__;
      const html = document.documentElement;
      const layout = html.getAttribute("data-layout");
      html.setAttribute("data-layout", "phone");
      const receipt = { id: "sale", communityId: "pilot", handle: "jules", updatedAt: 30, fullRefundAt: Date.now(),
        status: "payment_hold", cancellation: null };
      let records: any[] = [receipt];
      let emit: (() => void) | undefined;
      globals.__ARX_RUNTIME__ = { VITE_CONVEX_URL: "https://fixture.invalid" };
      globals.fixtureWatch = (name: string, args: any) => {
        assert(name === "communityMemberBilling:listMembershipRefunds" && args.authSubject === "owner" &&
          args.communityId === "pilot", "refunds were not scoped to this seller");
        return { localQueryResult: () => records, onUpdate: (fn: () => void) => { emit = fn; return () => {}; } };
      };
      try {
        flushSync(() => root.render(<FounderSettingsFixture pane="plans" />));
        await tick();
        await click("Review refunds");
        assert(document.body.innerText.includes("@jules") && document.body.innerText.includes("may charge again"), "missing refund risk");
        await click("Stop renewing");
        await click("Keep renewal");
        assert(!pending.length, "reviewing or keeping renewal sent a write");
        await click("Stop renewing");
        const control = button("Confirm cancellation")!.closest(".settings-v1-row-control")!;
        assert(control.scrollWidth <= control.clientWidth + 1, "refund buttons overflow phone width");
        await click("Confirm cancellation");
        const selection = pending[0];
        assert(pending.length === 1 && selection.kind === "stopCloudRefundedRenewal" &&
          selection.args.communityId === "pilot" && selection.args.id === receipt.id &&
          selection.args.updatedAt === receipt.updatedAt && selection.args.fullRefundAt === receipt.fullRefundAt,
        "stop omitted the reviewed payment or targeted the payer flow");
        selection.resolve({ ok: true });
        await tick();
        assert(document.body.innerText.includes("Waiting for Stripe") && !button("Stop renewing"), "submission repeated or confirmed too early");
        records = [{ ...receipt, cancellation: "failed", updatedAt: 31 }];
        emit!();
        await tick();
        assert(button("Retry cancellation") && document.body.innerText.includes("Another charge is possible"), "provider failure left no recovery");
        records = [{ ...receipt, cancellation: "confirmed", updatedAt: 32 }];
        emit!();
        await tick();
        assert(document.body.innerText.includes("Renewal stopped") && !button("Retry cancellation") && !button("Stop renewing"), "stop never confirmed");
      } finally {
        delete globals.fixtureWatch;
        globals.__ARX_RUNTIME__ = runtime;
        if (layout) html.setAttribute("data-layout", layout); else html.removeAttribute("data-layout");
      }
    });
    await test("member billing · leaving the account discards a late Stripe handoff", async () => {
      const page = await mountHook(props => props, { signedIn: true }, props => props.signedIn ? render(bill) : null);
      await click("Manage payment");
      assert(pending.length === 1 && pending[0].args.mode === "payment", "payment did not start");
      await page.update({ signedIn: false });
      const before = window.location.href;
      pending[0].resolve({ url: "#stale-payment" });
      await tick();
      assert(window.location.href === before, "another account's payment link was followed");
    });
    await test("member billing · a failed pod invoice targets its own payment, surfaces errors and can retry", async () => {
      const pod = { ...bill, id: "p1", channelId: "writers", title: "Writers · Book club", status: "past_due", period: "monthly" };
      await mountHook(props => props, pod, render);
      await click("Fix payment");
      assert(pending[0]?.kind === "openCloudMemberBilling" && pending[0].args.id === "p1" && pending[0].args.mode === "payment", "wrong invoice");
      pending[0].reject(new Error("provider unavailable"));
      await tick();
      assert(document.querySelector('[role="alert"]') && !button("Fix payment")?.disabled, "payment error hidden or stuck");
      await click("Check status");
      assert(pending[1]?.args.mode === "refresh" && pending[1].args.id === "p1", "wrong status target");
      pending[1].resolve({ url: null });
      await tick();
      assert(!document.querySelector('[role="alert"]'), "retry error stayed");
    });
    for (const phone of [false, true]) {
      await test("member billing · controls fit " + (phone ? "phone" : "desktop"), async () => {
        const html = document.documentElement;
        const previous = html.getAttribute("data-layout");
        html.setAttribute("data-layout", phone ? "phone" : "desktop");
        try {
          await mountHook(props => props, bill, () =>
            <div className="settings-page-v1" style={{ width: phone ? 320 : 720, padding: 16 }}>
              <SettingsPageHead title="Billing" />
              <MemberBillingRow session={session("payer")} bill={{ ...bill, title: "Writers · Book club", status: "past_due", channelId: "writers", amount: 500, period: "monthly" }} />
              <MemberBillingRow session={session("payer")} bill={bill} />
            </div>);
          for (const item of document.querySelectorAll(".settings-v1-row-control")) {
            assert(item.scrollWidth <= item.clientWidth + 1, "payment controls overflow");
          }
          await (window as any).captureLoadingProofState(phone ? "member-billing-phone" : "member-billing");
        } finally {
          if (previous) html.setAttribute("data-layout", previous);
          else html.removeAttribute("data-layout");
        }
      });
    }
  }
  for (const kind of ["global_settings", "discover", "community_events"] as const) {
    for (const target of ["alpha", "beta"]) {
      await test(`desktop rail ${kind} to ${target} preserves canonical navigation`, async () => {
        const communities = ["alpha", "beta"].map(id => ({ id, slug: id, name: id, avatar_url: null }));
        const snapshots: any[] = [];
        // A page you choose is a history step: the controller goes to the
        // address and the screen follows it (as applyLocationToState does).
        const navigated: string[] = [];
        const hook = await mountHook(() => {
          const [state, setState] = useState<any>({ activePage: kind === "global_settings" ? "settings" : kind === "discover" ? "discover" : "community", activeView: "home", communityTab: "events", activeCommunityId: "alpha", activeCommunitySlug: "alpha" });
          const route = useWebCommunityRouteController({
            ...state, communities, navigateTo: (path: string) => {
              navigated.push(path);
              const match = path.match(/^\/c\/([^/]+)\/chat$/);
              if (!match) throw new Error(`unexpected address ${path}`);
              setState((s: any) => ({ ...s, activePage: "community", activeView: "home", communityTab: "chat", activeCommunitySlug: match[1], activeCommunityId: match[1] }));
            },
            pushNavSnapshot: () => snapshots.push({ ...state }),
            setActivePage: (activePage: any) => setState((s: any) => ({ ...s, activePage })),
            setActiveView: (activeView: any) => setState((s: any) => ({ ...s, activeView })),
            applyCommunityShellState: (patch: any) => setState((s: any) => ({ ...s,
              ...(patch.communitySlug ? { activeCommunitySlug: patch.communitySlug, activeCommunityId: patch.communitySlug } : {}),
              ...(patch.communityTab ? { communityTab: patch.communityTab } : {}),
            })),
          });
          const actions = useWebCommunityNavigationActions({
            communities, selectedActiveCommunityId: state.activeCommunityId,
            communitySettingsDirtyRef: { current: false }, communityAgentConfigDirtyRef: { current: false },
            syncCommunitySelection: route.syncCommunitySelection,
          } as any);
          return { state, setState, shell: {
            showDesktopCommunityRail: true, destination: { kind }, railCommunities: communities,
            selectedActiveCommunitySlug: state.activeCommunitySlug, getCommunityRailItemBindings: () => ({}),
            communityRailAttentionById: {}, onSelectActiveCommunity: actions.handleSelectActiveCommunity,
            onOpenCommunityChat: route.openCommunityChat,
          } };
        }, {}, value => <WebCommunityRail presentation="desktop" communityShell={value.shell as any} />);
        (document.querySelector(`button[title="${target}"]`) as HTMLButtonElement).click();
        await tick();
        assert(hook.value.state.activeCommunityId === target, "selected requested community");
        if (kind === "community_events") {
          assert(hook.value.state.communityTab === "events" && snapshots.length === 0, "existing community tab remains unchanged");
          assert(navigated.length === 0, "switching community on a community page adds no history step here");
        } else {
          assert(hook.value.state.activePage === "community" && hook.value.state.communityTab === "chat", "rail leaves global surface for chat");
          assert(navigated.length === 1 && navigated[0] === `/c/${target}/chat`, "rail goes to the community's channels address as one history step");
          assert(snapshots.length === 1, "exactly one navigation snapshot");
          assert(snapshots[0].activeCommunityId === "alpha", "snapshot retains pre-click selection");
          flushSync(() => hook.value.setState(snapshots.pop()));
          await tick();
          assert(hook.value.state.activePage === (kind === "global_settings" ? "settings" : "discover"), "snapshot restores source page");
        }
      });
    }
  }
  await test("desktop rail rejected discard changes neither selection nor route", async () => {
    const originalConfirm = window.confirm;
    let selections = 0;
    let opens = 0;
    window.confirm = () => false;
    try {
      await mountHook(() => {
        const actions = useWebCommunityNavigationActions({
          selectedActiveCommunityId: "alpha", communitySettingsDirtyRef: { current: true },
          communityAgentConfigDirtyRef: { current: false }, syncCommunitySelection: () => selections++,
        } as any);
        return { showDesktopCommunityRail: true, destination: { kind: "global_settings" },
          railCommunities: [{ id: "beta", slug: "beta", name: "beta", avatar_url: null }],
          getCommunityRailItemBindings: () => ({}), communityRailAttentionById: {},
          onSelectActiveCommunity: actions.handleSelectActiveCommunity, onOpenCommunityChat: () => opens++,
        };
      }, {}, shell => <WebCommunityRail presentation="desktop" communityShell={shell as any} />);
      (document.querySelector('button[title="beta"]') as HTMLButtonElement).click();
      await tick();
      assert(selections === 0 && opens === 0, "discard rejection is inert");
    } finally { window.confirm = originalConfirm; }
  });
  await test("late billing result cannot repopulate a signed-out account", async () => {
    const props = {
      session: session("a"),
      ensureSession: async (s: any) => s,
      operatorComplimentaryAccess: false,
    };
    const hook = await mountHook(useWebFounderBillingController as any, props);
    assert(pending.length === 1, "one billing request");
    await hook.update({ ...props, session: null });
    pending[0].resolve({ communities: [{ community_id: "private-a" }] });
    await tick();
    assert(
      hook.value.overview.communities.length === 0,
      "old account result leaked after logout",
    );
    assert(!hook.value.isLoading, "stale request changed loading");
  });
  await test("event request order is intent order, not session resolution order", async () => {
    const ensures: Array<ReturnType<typeof deferred>> = [];
    const ensureSession = () => {
      const d = deferred();
      ensures.push(d);
      return d.promise;
    };
    const hook = await mountHook(
      (props) => {
        const [rows, setRows] = useState<any[]>([]);
        const [loading, setLoading] = useState(false);
        const [error, setError] = useState<string | null>(null);
        return {
          rows,
          loading,
          error,
          ...useCommunityEventsController({
            ...props,
            setCommunityEvents: setRows,
            setIsLoadingCommunityEvents: setLoading,
            setCommunityEventsError: setError,
          }),
        };
      },
      { activeCommunityId: "c", session: session("a"), ensureSession },
    );
    void hook.value.loadCommunityEvents("c", session("a"), {
      startIso: "old",
      endIso: "old-end",
    });
    void hook.value.loadCommunityEvents("c", session("a"), {
      startIso: "new",
      endIso: "new-end",
    });
    ensures[1].resolve(session("a"));
    await tick();
    ensures[0].resolve(session("a"));
    await tick();
    pending.find((r) => r.args.startIso === "new")!.resolve([{ id: "new" }]);
    await tick();
    pending.find((r) => r.args.startIso === "old")?.resolve([{ id: "old" }]);
    await tick();
    assert(
      hook.value.rows[0]?.id === "new",
      "older intent overwrote newer event range",
    );
    assert(!hook.value.loading, "event loading did not settle");
  });
  await test("profile hydration preserves intentionally cleared fields and crop edits", async () => {
    const hook = await mountHook(useWebProfileSettingsUiController as any, {
      profileStorageUserId: "a",
      initialProfileDraft: { name: "", handle: "", bio: "" },
      session: session("a"),
      cloudProfile: profile,
    });
    flushSync(() => hook.value.applyLoadedProfileToLocal(profile));
    flushSync(() => {
      hook.value.setProfileBio("");
      hook.value.setProfileAvatarFocusX(0.8);
    });
    flushSync(() =>
      hook.value.applyLoadedProfileToLocal({ ...profile, avatar_focus_x: 0.2 }),
    );
    assert(
      hook.value.profileBio === "",
      "late hydration refilled a cleared bio",
    );
    assert(
      hook.value.profileAvatarFocusX === 0.8,
      "late hydration reset edited crop",
    );
  });
  await test("profile draft cannot cross directly between signed-in accounts", async () => {
    const props = {
      profileStorageUserId: "a",
      initialProfileDraft: { name: "", handle: "", bio: "" },
      session: session("a"),
      cloudProfile: profile,
    };
    const hook = await mountHook(
      useWebProfileSettingsUiController as any,
      props,
    );
    flushSync(() => hook.value.setProfileBio("Private draft"));
    const oldAccountSetter = hook.value.setProfileBio;
    await hook.update({
      ...props,
      profileStorageUserId: "b",
      session: session("b"),
      cloudProfile: null,
    });
    flushSync(() => oldAccountSetter("Late result from account A"));
    assert(hook.value.profileBio === "", "draft from account A persisted in B");
  });
  await test("unresolved avatars do not show colored initials", async () => {
    flushSync(() =>
      root.render(
        <UserAvatar
          name="Ada"
          imageUrl={undefined}
          className="test-avatar"
          fallbackStyle={{ backgroundColor: "yellow" }}
        />,
      ),
    );
    await tick();
    assert(
      document.querySelector(".test-avatar")?.textContent === "",
      "unresolved identity shows initials",
    );
    assert(
      getComputedStyle(document.querySelector(".test-avatar")!)
        .backgroundColor !== "rgb(255, 255, 0)",
      "unresolved identity flashes yellow",
    );
  });
  if (baseline) return results;
  await test("Resources reads run in parallel and partial failure has a targeted Retry, not zero lessons", async () => {
    // The old files panel that drew this is gone (the Knowledge tab is KitClassroom);
    // the reads, the targeted failure and the Retry are checked on the controller itself.
    let ensures = 0;
    const hook = await mountHook(useResourcesHarness, {activeCommunityId:"c",session:session("a"),ensureSession:async (s:any)=>{ensures++;return s;}});
    assert(ensures === 1 && pending.length === 2, "initial read was duplicated or serial");
    pending.find((r)=>r.kind === "listCloudCommunityResourceModuleRows")!.resolve([courseFixture]);
    await tick();
    assert(hook.value.moduleRead.status === "ready" && hook.value.resourceRead.status === "pending" && !hook.value.resourceRead.hasData, "pending lessons reported as loaded");
    flushSync(()=>hook.value.setSelected("course"));
    pending.find((r)=>r.kind === "listCloudCommunityResourceRows")!.reject(new Error("Read unavailable"));
    await tick();
    assert(hook.value.selected === "course" && hook.value.resourceRead.status === "error", "failed read cleared selection or hid error");
    assert(hook.value.moduleRead.status === "ready" && hook.value.modules.length === 1, "one failed read cleared the other");
    // The retry's read stays open until it is answered below, so it isn't awaited here.
    void hook.value.retryResourceRead("resources");
    await tick();
    assert(ensures === 2 && pending.length === 3 && pending[2].kind === "listCloudCommunityResourceRows", "Retry refetched healthy collection");
    pending[2].resolve([]);
    await tick();
    assert(hook.value.resourceRead.status === "ready" && hook.value.resources.length === 0, "confirmed empty retry did not settle");
  });
  await test("Resources scope starts before session resolution and old accounts cannot repopulate", async () => {
    const ensures: Array<ReturnType<typeof deferred>> = [];
    const props = {activeCommunityId:"c",session:session("a"),ensureSession:()=>{const d=deferred();ensures.push(d);return d.promise;}};
    const hook = await mountHook(useResourcesHarness,props);
    await hook.update({...props,session:session("b")});
    ensures[0].resolve(session("a"));
    await tick();
    assert(pending.length === 0 && hook.value.resourceRead.status === "pending", "stale auth issued reads or stopped current loading");
    ensures[1].resolve(session("b"));
    await tick();
    assert(pending.length === 2,"current account did not issue parallel reads");
    await hook.update({...props,session:session("a")});
    pending[0].resolve([courseFixture]); pending[1].resolve([lessonFixture]);
    await tick();
    assert(hook.value.resources.length === 0 && hook.value.modules.length === 0,"old account data leaked into the new scope");
    ensures[2].resolve(session("a")); await tick();
    pending[2].resolve([]);pending[3].resolve([]);await tick();
    assert(hook.value.resourceRead.status === "ready" && hook.value.moduleRead.status === "ready","current scope stranded");
  });
  await test("Resources mutation notification refreshes each collection once and preserves a draft on failure", async () => {
    let ensures=0;
    const hook=await mountHook(useResourcesHarness,{activeCommunityId:"c",session:session("a"),ensureSession:async(s:any)=>{ensures++;return s;}});
    pending[0].resolve([courseFixture]);pending[1].resolve([lessonFixture]);await tick();
    flushSync(()=>hook.value.resourceEditor.beginInlineEditResource(lessonFixture));
    flushSync(()=>hook.value.resourceEditor.onChangeBody("Unsaved lesson edit"));
    dispatchCommunityResourcesMutated({communityId:"c"});await tick();
    assert(ensures===2 && pending.length===4,"mutation event duplicated reads");
    pending[2].reject(new Error("Courses unavailable"));pending[3].reject(new Error("Lessons unavailable"));await tick();
    assert(hook.value.resources[0]?.id==="lesson" && hook.value.resourceEditor.bodyInput==="Unsaved lesson edit","refresh error erased data or draft");
  });
  await test("Resources successful publish is not rolled back when refresh fails", async () => {
    const hook=await mountHook(useResourcesHarness,{activeCommunityId:"c",session:session("a"),ensureSession:async(s:any)=>s});
    pending[0].resolve([courseFixture]);pending[1].resolve([lessonFixture]);await tick();
    const saved=hook.value.handleSetModuleStatus(courseFixture,"live");await tick();
    assert(pending[2].kind==="saveCloudCommunityResourceModule","wrong write");pending[2].resolve(null);await tick();
    assert(pending.length===5,"publish duplicated module refresh");
    pending[3].reject(new Error("refresh failed"));pending[4].reject(new Error("refresh failed"));
    assert(await saved,"saved publish reported as failure");await tick();
    assert(hook.value.modules[0].module_status==="live" && hook.value.moduleRead.status==="error","successful publish rolled back or refresh failure hidden");
  });
  await test("Resources failed publish rolls back without refreshing", async () => {
    const hook=await mountHook(useResourcesHarness,{activeCommunityId:"c",session:session("a"),ensureSession:async(s:any)=>s});
    pending[0].resolve([courseFixture]);pending[1].resolve([lessonFixture]);await tick();
    const saved=hook.value.handleSetModuleStatus(courseFixture,"live");await tick();
    pending[2].reject(new Error("Write refused"));
    assert(!(await saved),"failed write reported success");await tick();
    assert(pending.length===3 && hook.value.modules[0].module_status==="draft","failed write refreshed or did not roll back");
  });
  await test("Resources read intent wins over late session resolution within the same scope", async () => {
    const ensures: Array<ReturnType<typeof deferred>>=[];
    const hook=await mountHook(useResourcesHarness,{activeCommunityId:"c",session:session("a"),ensureSession:()=>{const d=deferred();ensures.push(d);return d.promise;}});
    const retry=hook.value.refreshCommunityResources("c",session("a"));await tick();
    ensures[1].resolve(session("a"));await tick();
    pending[0].resolve([courseFixture]);pending[1].resolve([lessonFixture]);await retry;await tick();
    ensures[0].resolve(session("a"));await tick();
    assert(pending.length===2 && hook.value.resources[0]?.id==="lesson" && hook.value.resourceRead.status==="ready","late session superseded newer read");
  });
  await test("Resources reorder refreshes lessons only", async () => {
    const hook=await mountHook(useResourcesHarness,{activeCommunityId:"c",session:session("a"),ensureSession:async(s:any)=>s});
    pending[0].resolve([courseFixture]);pending[1].resolve([lessonFixture]);await tick();
    const saved=hook.value.handleReorderResources("course",["lesson"]);await tick();
    assert(pending[2].kind==="reorderCloudCommunityResources","wrong reorder write");pending[2].resolve(null);await tick();
    assert(pending.length===4 && pending[3].kind==="listCloudCommunityResourceRows","reorder reread unchanged courses");
    pending[3].resolve([lessonFixture]);assert(await saved,"reorder failed");
  });
  for (const invalid of [null,session("b"),"rejected"]) await test(`Resources ${invalid === null ? "missing" : invalid === "rejected" ? "rejected" : "mismatched"} session settles without unauthorized reads`,async()=>{
    const hook=await mountHook(useResourcesHarness,{activeCommunityId:"c",session:session("a"),ensureSession:async()=>{if(invalid==="rejected")throw new Error("Session failure");return invalid;}});
    assert(pending.length===0 && hook.value.resourceRead.status==="error" && hook.value.moduleRead.status==="error","session failure stranded loading or queried resources");
  });
  await test("Resources overflow is explicit rather than a truncated lesson count", async()=>{
    const hook=await mountHook(useResourcesHarness,{activeCommunityId:"c",session:session("a"),ensureSession:async(s:any)=>s});
    assert(pending.every(r=>r.args.limit===201),"missing overflow sentinel");
    pending[0].resolve([courseFixture]);pending[1].resolve(Array.from({length:201},(_,i)=>({...lessonFixture,id:String(i)})));await tick();
    assert(hook.value.resourceRead.status==="error" && !hook.value.resourceRead.hasData && hook.value.resources.length===0,"truncated rows presented as complete");
  });
  await test("Events clock wakes at a boundary without focus or polling", async () => {
    const starts=Date.now()+150;
    const events=[{starts_at:new Date(starts).toISOString(),ends_at:new Date(starts+150).toISOString()}];
    const hook=await mountHook((props)=>({now:useCommunityEventClock(props.events,props.paused)}),{events,paused:false});
    await new Promise(resolve=>setTimeout(resolve,350));await tick();
    assert(hook.value.now>=starts+150,"boundary timer did not advance");
    await hook.update({events,paused:true});
    const frozen=hook.value.now;window.dispatchEvent(new Event("focus"));await tick();
    assert(hook.value.now===frozen,"paused clock advanced");
    await hook.update({events,paused:false});assert(hook.value.now>frozen,"unpaused clock did not catch up");
  });
  await test("Events list preserves chronology, featured/later/past split, and scroll ownership", async () => {
    const realNow = Date.now;
    Date.now = () => agendaNow;
    try {
      const hook = await mountHook((props) => props, { rows: agendaRows }, (props) => <AgendaFixture {...props} />);
      const scroller = document.querySelector<HTMLElement>(".community-tab-scroll")!;
      const visibleIds = () => [...document.querySelectorAll('[id^="community-event-"]')].map(row => row.id);
      const expectedUpcoming = agendaRows.filter((row) => Date.parse(row.ends_at!) > agendaNow).map((row) => `community-event-${row.id}`);
      assert(visibleIds().join() === expectedUpcoming.join(), "upcoming events are not chronological");
      assert(scroller.scrollTop === 0 && document.scrollingElement!.scrollTop === 0, "entry moved the reader");
      assert(!document.querySelector(".community-events-month-nav, .community-events-today-btn, .community-events-month-note"), "retired classic calendar chrome returned");
      const showPastButton = document.querySelector('button[aria-expanded="false"]') as HTMLButtonElement | null;
      assert(Boolean(showPastButton), "past events toggle missing when upcoming events exist");
      await (window as any).captureLoadingProofState("events-agenda");
      showPastButton!.click(); await tick();
      assert(visibleIds().length === agendaRows.length, "expanding past events did not reveal full history");
      scroller.scrollTop = 200;
      const expectedScroll = scroller.scrollTop;
      const originalFeatured = document.querySelector('[id^="community-event-"]');
      await hook.update({ rows: [...agendaRows] });
      window.dispatchEvent(new Event("focus")); await tick();
      assert(expectedScroll > 0 && scroller.scrollTop === expectedScroll && document.querySelector('[id^="community-event-"]') === originalFeatured, "refresh/resume moved or remounted events");
      await (window as any).captureLoadingProofState("events-agenda-history");
    } finally { Date.now = realNow; }
  });
  await test("Events delayed initial data never repositions the reader", async () => {
    const realNow = Date.now; Date.now = () => agendaNow;
    try {
      const hook = await mountHook((props) => props, { rows: [], loading: true }, (props) => <AgendaFixture {...props} />);
      const scroller = document.querySelector<HTMLElement>(".community-tab-scroll")!;
      await hook.update({ rows: agendaRows, loading: false });
      assert(scroller.scrollTop === 0, "late data moved the reader");
    } finally { Date.now = realNow; }
  });
  await test("Events ended carryovers remain visible and empty states stay honest", async () => {
    const realNow = Date.now; Date.now = () => agendaNow;
    try {
      const carryover = { ...agendaEvent("Carryover", 0), ends_at: new Date(2026, 8, 1, 2).toISOString() };
      const rows = [carryover, agendaEvent("Earlier call", 2)];
      const hook = await mountHook((props) => props, { rows }, (props) => <AgendaFixture {...props} />);
      const renderedRows = [...document.querySelectorAll('[id^="community-event-"]')];
      assert(renderedRows.length === 2, "ended carryover disappeared");
      assert(!document.querySelector('a[href="https://example.test/call"]'), "past event should not show Join action");
      assert(!document.querySelector(".community-events-month-nav, .community-events-month-note"), "retired month chrome returned");
      await hook.update({ rows: [] });
      assert(document.body.textContent?.includes("Nothing is planned"), "empty state copy missing");
    } finally { Date.now = realNow; }
  });
  await test("Events rolls forward on resume and transitions to past history", async () => {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const upcoming = {
        id: "rollover", parent_event_id: "rollover", title: "Rollover call", status: "live",
        starts_at: new Date(now + 60000).toISOString(), ends_at: new Date(now + 120000).toISOString(),
        timezone: "UTC", recurrence_frequency: "none", url: "https://example.test/call", location_type: "online",
      };
      await mountHook(() => {
        const [month, setMonth] = useState(new Date(now).toISOString());
        return { month, setMonth };
      }, {}, (value) => <WebCommunityEventsSection capabilities={{hasActiveCommunity:true,activeCommunityName:"Test",canManageEvents:false}}
        state={{events:[upcoming] as any,visibleMonthIso:value.month,isLoadingEvents:false,hasLoadedVisibleRange:true,eventsError:null}}
        actions={{setVisibleMonthIso:value.setMonth,getVisibleRange:()=>eventRange,reloadEvents:async()=>{},saveEvent:async()=>false,cancelEvent:async()=>false}} />);
      now += 60000;
      window.dispatchEvent(new Event("focus"));
      await tick();
      assert(document.body.textContent?.includes("Happening now"), "resume did not transition to ongoing");
      await (window as any).captureLoadingProofState("events-ongoing");
      now += 60000;
      window.dispatchEvent(new Event("focus"));
      await tick();
      assert(!document.querySelector('a[href="https://example.test/call"]'), "past event kept Join action");
      assert(document.querySelector("#community-event-rollover") !== null, "ended event disappeared from past history");
      await (window as any).captureLoadingProofState("events-history");
    } finally { Date.now = realNow; }
  });
  for (const failure of ["missing", "mismatched", "rejected"]) {
    await test(`production Events Retry owns ${failure} session failure and recovery`, async () => {
      let mode = failure;
      let ensures = 0;
      const hook = await mountHook(useWebEventsHarness, {
        activeCommunityId: "c",
        session: session("a"),
        ensureSession: async () => {
          ensures += 1;
          if (mode === "rejected") throw new Error("Session unavailable. Try again.");
          return mode === "missing" ? null : session(mode === "mismatched" ? "b" : "a");
        },
      }, renderEvents);
      await hook.value.reloadActiveEvents(hook.value.eventsVisibleRange);
      await tick();
      assert(ensures === 1, "Retry resolved the session more than once");
      assert(!hook.value.loading && hook.value.error, "wrapper bypassed recoverable error state");
      assert(pending.length === 0, "unauthorized Events query issued");
      const retry = document.querySelector('[role="alert"] button') as HTMLButtonElement;
      assert(retry && !document.body.textContent?.includes("Nothing is planned"), "missing honest Retry UI");
      mode = "ready";
      retry.click();
      await tick();
      assert(ensures === 2 && pending.length === 1, "recovery did not use one session resolution and one query");
      assert(hook.value.loading && !hook.value.error, "recovery retained stale error");
      pending[0].resolve([]);
      await tick();
      assert(hook.value.loaded && !hook.value.loading && !hook.value.error, "recovery did not settle");
      assert(document.body.textContent?.includes("Nothing is planned"), "confirmed empty range missing");
    });
  }
  for (const changedScope of ["account", "community", "range"]) {
    await test(`production Events Retry ignores a late session after ${changedScope} change`, async () => {
      const ensures: Array<ReturnType<typeof deferred>> = [];
      const props = {
        activeCommunityId: "c",
        session: session("a"),
        ensureSession: () => {
          const d = deferred();
          ensures.push(d);
          return d.promise;
        },
      };
      const hook = await mountHook(useWebEventsHarness, props);
      const old = hook.value.reloadActiveEvents(hook.value.eventsVisibleRange);
      if (changedScope === "range") {
        const nextMonth = new Date(hook.value.eventsVisibleMonthIso);
        nextMonth.setMonth(nextMonth.getMonth() + 1);
        flushSync(() => hook.value.setEventsVisibleMonthIso(nextMonth.toISOString()));
        await tick();
      } else {
        await hook.update({ ...props, ...(changedScope === "account"
          ? { session: session("b") } : { activeCommunityId: "d" }) });
      }
      const next = hook.value.reloadActiveEvents(hook.value.eventsVisibleRange);
      ensures[0].resolve(session("a"));
      await tick();
      assert(pending.length === 0 && ensures.length === 2, "obsolete Retry re-resolved auth or queried Events");
      await old;
      assert(hook.value.loading && !hook.value.error, "obsolete Retry interrupted current loading");
      ensures[1].resolve(session(changedScope === "account" ? "b" : "a"));
      await tick();
      assert(pending.length === 1, "current Retry did not query exactly once");
      assert(pending[0].args.communityId === (changedScope === "community" ? "d" : "c"), "wrong community queried");
      assert(pending[0].args.startIso === hook.value.eventsVisibleRange.startIso, "wrong range queried");
      pending[0].resolve([{ id: "current" }]);
      await next;
      await tick();
      assert(hook.value.rows[0]?.id === "current" && !hook.value.loading, "current result not committed");
    });
  }
  await test("production Events Retry preserves intent order within the same range", async () => {
    const ensures: Array<ReturnType<typeof deferred>> = [];
    const hook = await mountHook(useWebEventsHarness, {
      activeCommunityId: "c",
      session: session("a"),
      ensureSession: () => {
        const d = deferred();
        ensures.push(d);
        return d.promise;
      },
    });
    const old = hook.value.reloadActiveEvents(hook.value.eventsVisibleRange);
    const next = hook.value.reloadActiveEvents(hook.value.eventsVisibleRange);
    ensures[1].resolve(session("a"));
    await tick();
    assert(ensures.length === 2 && pending.length === 1, "newer Retry did not query with a single session resolution");
    pending[0].resolve([{ id: "newer" }]);
    await next;
    ensures[0].reject(new Error("Obsolete session failure"));
    await old;
    await tick();
    assert(hook.value.rows[0]?.id === "newer" && !hook.value.loading && !hook.value.error, "older failure overwrote newer success");
    assert(pending.length === 1, "obsolete Retry issued another query");
  });
  for (const invalidSession of [null, session("b"), "rejected"]) {
    const failure =
      invalidSession === "rejected"
        ? "rejected"
        : invalidSession
          ? "mismatched"
          : "missing";
    await test(`Events ${failure} session stops loading, avoids false emptiness and retries`, async () => {
      let usable: any = invalidSession;
      const hook = await mountHook(
        useEventsHarness,
        {
          activeCommunityId: "c",
          session: session("a"),
          visibleRange: eventRange,
          ensureSession: async () => {
            if (usable === "rejected")
              throw new Error("Session service unavailable. Try again.");
            return usable;
          },
        },
        renderEvents,
      );
      await hook.value.loadCommunityEvents("c", session("a"), eventRange);
      await tick();
      assert(
        !hook.value.loading && hook.value.error,
        "current auth failure was silent",
      );
      assert(
        pending.length === 0,
        "events query issued without matching session",
      );
      assert(
        document.querySelector('[role="alert"]'),
        "missing rendered recovery message",
      );
      assert(
        !document.body.textContent?.includes("Loading events"),
        "unresolved range still looks loading",
      );
      assert(
        !document.body.textContent?.includes("Nothing is planned"),
        "failure presented as empty success",
      );
      if (failure === "missing")
        await (window as any).captureLoadingProofState("events-session-error");
      usable = session("a");
      (
        document.querySelector('[role="alert"] button') as HTMLButtonElement
      ).click();
      await tick();
      assert(
        hook.value.loading && !hook.value.error,
        "retry did not clear current error",
      );
      pending[0].resolve([]);
      await tick();
      assert(
        hook.value.loaded && !hook.value.loading && !hook.value.error,
        "retry failed to settle",
      );
      assert(
        document.body.textContent?.includes("Nothing is planned"),
        "confirmed empty result not shown",
      );
    });
    await test(`Profile ${failure} session preserves draft, reports failure and permits retry`, async () => {
      let usable: any = invalidSession;
      let signInRequests = 0;
      const hook = await mountHook(
        useProfileHarness,
        {
          session: session("a"),
          ensureSession: async () => {
            if (usable === "rejected")
              throw new Error("Session service unavailable. Try again.");
            return usable;
          },
          onProfileSaveUnauthenticated: () => {
            signInRequests += 1;
          },
        },
        renderProfile,
      );
      flushSync(() => {
        hook.value.ui.applyLoadedProfileToLocal(profile);
        hook.value.ui.setProfileBio("Keep my edit");
      });
      assert(
        !(await hook.value.admin.saveProfileToCloud()),
        "invalid session save succeeded",
      );
      await tick();
      assert(
        hook.value.ui.profileSaveError &&
          signInRequests === (failure === "rejected" ? 0 : 1),
        "save failure gave no recovery feedback",
      );
      assert(
        document.querySelector('[role="alert"]')?.textContent ===
          hook.value.ui.profileSaveError,
        "save error not rendered",
      );
      assert(
        !hook.value.ui.isSavingProfile && hook.value.ui.isProfileDirty && hook.value.ui.profileNeedsSave,
        "failed save stranded or cleared draft",
      );
      assert(
        hook.value.ui.profileBio === "Keep my edit" && pending.length === 0,
        "draft lost or write preparation issued",
      );
      if (failure === "missing")
        await (window as any).captureLoadingProofState("profile-session-error");
      usable = session("a");
      const retry = hook.value.admin.saveProfileToCloud();
      await tick();
      assert(!hook.value.ui.profileSaveError, "retry kept stale save error");
      assert(document.querySelector('[role="status"]')?.textContent === "Saving…", "canonical status did not announce saving");
      pending[0].resolve({ url: null, storageId: null });
      await tick();
      pending[1].resolve({ ...profile, user_id: "a", bio: "Keep my edit" });
      assert(await retry, "retry remained locked");
      await tick();
      assert(
        !hook.value.ui.isSavingProfile && !hook.value.ui.isProfileDirty,
        "retry did not acknowledge saved draft",
      );
      const statuses = document.querySelectorAll('[role="status"]');
      assert(statuses.length === 1 && statuses[0].textContent === "Saved", "Profile has duplicate or missing saved feedback");
      flushSync(() => hook.value.ui.setProfileBio("A newer edit"));
      assert(document.querySelector('[role="status"]')?.textContent === "Unsaved", "new edit retained stale saved feedback");
    });
  }
  await test("obsolete Events session failures cannot interrupt a newer request", async () => {
    const ensures: Array<ReturnType<typeof deferred>> = [];
    const hook = await mountHook(useEventsHarness, {
      activeCommunityId: "c",
      session: session("a"),
      ensureSession: () => {
        const d = deferred();
        ensures.push(d);
        return d.promise;
      },
    });
    const old = hook.value.loadCommunityEvents("c", session("a"), eventRange);
    const next = hook.value.loadCommunityEvents("c", session("a"), eventRange);
    ensures[0].resolve(null);
    await old;
    await tick();
    assert(
      hook.value.loading && !hook.value.error,
      "obsolete failure interrupted current request",
    );
    ensures[1].resolve(session("a"));
    await tick();
    pending[0].resolve([]);
    await next;
    await tick();
    assert(
      !hook.value.loading && !hook.value.error,
      "current request did not complete",
    );
  });
  await test("account switch suppresses stale Events session failure", async () => {
    const ensure = deferred();
    const props = {
      activeCommunityId: "c",
      session: session("a"),
      ensureSession: () => ensure.promise,
    };
    const hook = await mountHook(useEventsHarness, props);
    const old = hook.value.loadCommunityEvents("c", session("a"), eventRange);
    await hook.update({ ...props, session: session("b") });
    ensure.resolve(null);
    await old;
    await tick();
    assert(
      !hook.value.error && pending.length === 0,
      "old session failure affected new account",
    );
  });
  for (const completion of ["missing", "rejected"] as const) {
    await test(`account switch suppresses ${completion} Profile session failure`, async () => {
      const ensure = deferred();
      let signInRequests = 0;
      const props = {
        session: session("a"),
        ensureSession: () => ensure.promise,
        onProfileSaveUnauthenticated: () => {
          signInRequests += 1;
        },
      };
      const hook = await mountHook(useProfileHarness, props);
      const save = hook.value.admin.saveProfileToCloud();
      await hook.update({ ...props, session: session("b") });
      if (completion === "missing") ensure.resolve(null);
      else ensure.reject(new Error("old auth error"));
      assert(!(await save), "stale save accepted");
      await tick();
      assert(
        !hook.value.ui.profileSaveError && signInRequests === 0,
        "stale failure affected new account",
      );
      assert(
        !hook.value.ui.isSavingProfile && pending.length === 0,
        "stale save issued work or left spinner",
      );
    });
  }
  await test("profile save acknowledges only the submitted revision", async () => {
    const hook = await mountHook(useProfileHarness, {
      session: session("a"),
      ensureSession: async (s: any) => s,
    });
    flushSync(() => hook.value.ui.applyLoadedProfileToLocal(profile));
    flushSync(() => hook.value.ui.setProfileBio("Submitted bio"));
    const save = hook.value.admin.saveProfileToCloud();
    await tick();
    pending
      .find((p) => p.kind === "prepareCloudProfileAvatarField")!
      .resolve({ url: null, storageId: null });
    await tick();
    assert(
      pending.find((p) => p.kind === "upsertCloudProfileDetail")?.args.bio ===
        "Submitted bio",
      "saved payload changed after click",
    );
    flushSync(() => hook.value.ui.setProfileBio("Newer edit"));
    pending
      .find((p) => p.kind === "upsertCloudProfileDetail")!
      .resolve({ ...profile, user_id: "a", bio: "Submitted bio" });
    assert(await save, "save should succeed");
    await tick();
    assert(
      hook.value.ui.profileBio === "Newer edit",
      "save completion erased a newer edit",
    );
    assert(
      hook.value.cloudProfile.bio === "Submitted bio",
      "server baseline not updated",
    );
    assert(hook.value.ui.isProfileDirty, "newer draft marked saved");
  });
  await test("account change during avatar preparation prevents the profile write", async () => {
    const props = { session: session("a"), ensureSession: async (s: any) => s };
    const hook = await mountHook(useProfileHarness, props);
    const save = hook.value.admin.saveProfileToCloud();
    await tick();
    await hook.update({ ...props, session: session("b") });
    pending
      .find((p) => p.kind === "prepareCloudProfileAvatarField")!
      .resolve({ url: null, storageId: null });
    assert(!(await save), "stale save was accepted");
    await tick();
    assert(
      !pending.some((p) => p.kind === "upsertCloudProfileDetail"),
      "write issued under stale account",
    );
    assert(
      hook.value.ui.profileBio === "",
      "old draft appeared in new account",
    );
  });
  await test("profile read failure is not missing and retry can resolve an absent profile", async () => {
    const hook = await mountHook(useProfileHarness, {
      session: session("a"),
      ensureSession: async (s: any) => s,
    });
    const read = hook.value.admin.loadSelfProfile(session("a"));
    await tick();
    pending[0].reject(new Error("offline"));
    await read;
    await tick();
    assert(
      hook.value.ui.profileLoadStatus === "error",
      "failed read was hidden",
    );
    const retry = hook.value.admin.loadSelfProfile(session("a"));
    await tick();
    pending[1].resolve(null);
    await retry;
    await tick();
    assert(
      hook.value.ui.profileLoadStatus === "missing",
      "successful absence not distinguished",
    );
  });
  await test("stale billing error cannot replace the new account result", async () => {
    const props = {
      session: session("a"),
      ensureSession: async (s: any) => s,
      operatorComplimentaryAccess: false,
    };
    const hook = await mountHook(useWebFounderBillingController as any, props);
    await hook.update({ ...props, session: session("b") });
    pending[1].resolve({ communities: [{ community_id: "b" }] });
    await tick();
    pending[0].reject(new Error("old account error"));
    await tick();
    assert(
      hook.value.overview.communities[0]?.community_id === "b" &&
        hook.value.error === null,
      "stale billing error affected new account",
    );
  });
  await test("StrictMode replay does not strand active profile loading", async () => {
    let value: any;
    const Component = () => {
      value = useProfileHarness({
        session: session("a"),
        ensureSession: async (s: any) => s,
        profileIsActive: true,
      });
      return null;
    };
    flushSync(() =>
      root.render(
        <React.StrictMode>
          <Component />
        </React.StrictMode>,
      ),
    );
    await tick();
    const reads = pending.filter(
      (p) => p.kind === "fetchCloudProfileDetailByUserId",
    );
    assert(reads.length > 0, "active profile read never started");
    for (const read of reads) read.resolve({ ...profile, user_id: "a" });
    await tick();
    assert(
      value.ui.profileLoadStatus === "ready",
      "StrictMode left a stale in-flight lock",
    );
  });
  for (const journey of ["onboarding", "bridge", "founder"]) {
    const bridge = journey === "bridge";
    const founder = journey === "founder";
    await test(`account setup · ${journey} retries without a photo and continues once`, async () => {
      const user = { ...session(bridge ? "bridge-member" : "new-member"), access_token: "fixture", expires_at: 4102444800 };
      const getSession = () => user;
      let entries = 0;
      let opened = 0;
      if (founder) storeAuthResumeState({ intent: { reason: "create_community", payload: { draft: null } } });
      const hook = await mountHook(() => {
        const [page, setPage] = useState<"onboarding" | "discover">("onboarding");
        const [creating, setCreating] = useState(false);
        const controller = useWebOnboardingProfileController({
          session: user, getSession, ensureSession: async () => user, requireSignIn: () => {},
          profileStorageUserId: user.user.id, activePage: page, publicRouteKind: "app",
          shouldHydrateAccountSetup: false, isAuthBootstrapComplete: false, resumeEpoch: 0,
        });
        const { resumePendingAuthIntent } = useWebPendingAuthIntentController({
          session: user, canOpenCreateCommunity: page === "discover" && controller.isAccountSetupCompleteForBuilderActions,
          isCreateModalOpen: creating, openCreateCommunity: () => { opened++; setCreating(true); },
          routeTryPolynetFree: controller.routeTryPolynetFree,
        });
        controller.actionsRef.current = {
          resumePendingAuthIntent,
          navigateTo: (path, opts) => { if (path === "/discover" && opts?.replace) setPage("discover"); },
          enterDefaultDestination: async () => { entries++; return true; },
        };
        const { model } = useWebAccountSetupSurfaceController({
          session: user, getSession, profile: controller.profile, isSaving: controller.isSavingOnboarding,
          error: controller.onboardingError, onAvatarUpload: () => {},
        });
        return { controller, model };
      }, {}, ({ controller, model }) => {
        const props = { accountSetupStatus: controller.effectiveAccountSetupStatus, setup: model };
        const submit = controller.completeAccountSetupAndContinue;
        return bridge
          ? <WebPlatformBridgePage bridge={{ ...props, variant: "platform", communityName: "Polynet", communityAvatarUrl: null,
              paidReceiptLabel: null, enterLabel: "Enter Polynet", onEnter: submit }} />
          : <WebOnboardingPage {...props} onCompleteAccountSetup={submit} />;
      });
      if (founder) {
        await hook.value.controller.actionsRef.current.resumePendingAuthIntent();
        await tick();
        assert(!opened && readAuthResumeState()?.subject === user.user.id, "start consumed before profile");
      }
      flushSync(() => {
        hook.value.controller.profile.applyLoadedProfileToLocal(profile);
        hook.value.controller.setAccountSetupStatus(buildAccountSetupStatus({ hasAcceptedPlatformLegal: bridge }));
      });
      const request = async (kind: string) => {
        const deadline = performance.now() + 2000;
        while (!pending.length && performance.now() < deadline) await tick();
        const next = pending.shift();
        if (next?.kind !== kind) throw new Error(`Expected ${kind}, got ${next?.kind ?? hook.value.controller.onboardingError}`);
        return next;
      };
      (await request("checkCloudProfileHandleAvailability")).resolve({
        available: true, status: "available", handle: "ada", normalized_handle: "ada",
      });
      await tick();
      const submit = document.querySelector<HTMLButtonElement>(".account-setup-primary")!;
      if (!bridge) {
        submit.click();
        await tick();
        assert(!pending.length && document.querySelector(".account-setup-guidance")?.textContent?.includes("terms"), "consent skipped");
        document.querySelector<HTMLInputElement>(".account-setup-legal input")!.click();
        await tick();
      }
      for (const retry of [false, true]) {
        submit.click();
        submit.click();
        const avatar = await request("prepareCloudProfileAvatarField");
        assert(avatar.args.nextValue === null, "photo required");
        avatar.resolve({ url: null, storageId: null });
        const save = await request("upsertCloudProfileDetail");
        assert(save.args.displayName === "Ada" && save.args.handle === "ada" && save.args.bio === profile.bio, "profile lost");
        assert(save.args.avatarUrl === null && save.args.avatarStorageId === null, "unexpected photo");
        assert(Boolean(save.args.termsOfServiceVersion && save.args.privacyPolicyVersion) === !bridge, "wrong consent");
        if (!retry) save.reject(new Error("offline"));
        else save.resolve({ ...profile, user_id: user.user.id, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          account_setup: buildAccountSetupStatus({ displayName: "Ada", handle: "ada", hasAcceptedPlatformLegal: true }) });
        await tick();
        assert(!pending.length && entries === Number(retry && !founder) && opened === Number(retry && founder), "duplicate save or wrong continuation");
        if (founder) assert(!!readAuthResumeState() === !retry, "lost intent on failed save or failed to consume on open");
        if (!retry) assert(!submit.disabled && hook.value.controller.onboardingError, "no recovery after failed save");
      }
    });
  }
  for (const access of ["approval", "open", "paid"] as const) {
    await test(`founder chooses ${access} independently of Discover and retains it through Back`, async () => {
      const submissions: CommunityLaunchOffer[] = [];
      const noop = () => {};
      const initialLaunch = { about: "Morning swims", listed: false, monthlyCents: null, instantJoin: access === "open" };
      flushSync(() => root.render(<KitStartCommunity titleId="launch" name="Swim" slug="swim" oneLiner="Meet weekly"
        hostName="Ada" hostAvatarUrl={null} avatarUrl={null} bannerUrl={null} error={null} hasSession
        isPaidSetup={false} isDismissible isCreating={false} isProcessingAvatar={false} isProcessingBanner={false}
        onClose={noop} onUploadAvatar={noop} onUploadBanner={noop} onRemoveAvatar={noop} onRemoveBanner={noop}
        onChangeName={noop} onChangeOneLiner={noop} onChangeSlug={noop} onChangeSlugEdited={noop}
        initialLaunch={access === "open" ? initialLaunch : undefined} onCreate={value => { submissions.push(value); }} />));
      const button = (label: string) => Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === label)!;
      const choice = (label: string) => Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio"]'))
        .find(input => input.labels?.[0]?.textContent === label)!;
      const listing = () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      const click = (element: HTMLElement) => flushSync(() => element.click());
      click(button("Next"));
      const label = access === "open" ? "Free with instant join" : access === "paid" ? "Paid membership" : "Free with host approval";
      assert(choice(access === "open" ? label : "Free with host approval").checked && !listing().checked, "wrong initial access");
      click(choice("Free with instant join"));
      click(listing());
      assert(choice("Free with instant join").checked, "listing changed admission");
      click(choice(label));
      if (access === "paid") {
        const price = document.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!;
        const setPrice = (value: string) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(price, value);
          flushSync(() => price.dispatchEvent(new Event("input", { bubbles: true })));
        };
        setPrice("29.555");
        assert(button("Create community").disabled && document.body.innerText.includes("Paid joining paused"), "invalid price offered free entry");
        setPrice("29.55");
      }
      click(button("Back"));
      click(button("Next"));
      assert(choice(label).checked && listing().checked && !submissions.length, "navigation lost or submitted the offer");
      click(button("Create community"));
      const offer = submissions[0];
      assert(submissions.length === 1 && offer.listed && offer.monthlyCents === (access === "paid" ? 2955 : null)
        && offer.instantJoin === (access === "open" ? true : undefined)
        && offer.about === (access === "open" ? "Morning swims" : ""), "wrong creation payload");
    });
  }
  await test("founder invite waits for matching saved and public offers, including after a retry", async () => {
    const invite = () => document.querySelector('input[aria-label="Your invite link"]');
    const retry = async () => {
      Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Check again")!.click();
      await tick();
    };
    const latest = (kind: string) => pending.filter(p => p.kind === kind).at(-1)!;
    const saved = {
      community_id: "swim", slug: "swim", visibility: "unlisted", entry_policy: "paid_subscription",
      pricing: { mode: "monthly", monthly_amount_base_units: 2900 },
    };
    flushSync(() => root.render(<WebCommunityLaunchStep community={{ id: "swim", slug: "swim", name: "Swim" }}
      ensureSession={async () => session("owner")} onComplete={async () => true} />));
    await tick();
    assert(!invite(), "invite visible during read");
    latest("fetchCloudCommunitySettings").reject(new Error("offline"));
    await tick();
    assert(!invite(), "invite visible after failed read");
    await retry();
    latest("fetchCloudCommunitySettings").resolve({ ...saved, pending_monthly_cents: 2900 });
    await tick();
    assert(!invite() && document.body.textContent?.includes("Joining is paused"), "paused launch exposed sharing");
    const page = {
      available: true, community: { id: "swim", slug: "swim", name: "Swim", about: "Meet at dawn" },
      signed_in: false, gate: "checkout", listed: false, plans: [{ plan: null, billing_period: "monthly", price: "$29" }],
    };
    for (const candidate of [
      { ...page, signed_in: true }, { ...page, community: { ...page.community, slug: "other" } },
      { ...page, gate: "join" }, { ...page, listed: true },
      { ...page, plans: [{ ...page.plans[0], price: "$19" }, ...page.plans] }, page,
    ]) {
      await retry();
      latest("fetchCloudCommunitySettings").resolve(saved);
      await tick();
      assert(!invite(), "invite visible before visitor check");
      latest("fetchCommunityLanding").resolve(candidate);
      await tick();
      assert(Boolean(invite()) === (candidate === page), "invitation disagreed with public offer");
      assert(document.body.innerText.includes("Meet at dawn") === Boolean(invite()), "unverified preview");
    }
    assert(document.body.innerText.includes("Join for $29/month"), "missing public action");
    assert(!document.body.innerText.includes("Copy setup prompt"), "optional tools distracted from sharing");
    Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("AI and app setup"))!.click();
    await tick();
    assert(document.body.innerText.includes("Copy setup prompt"), "optional setup unreachable");
    assert(!pending.some(p => p.kind === "recordCommunityLandingVisit"), "founder verification counted as a visitor");
  });
  for (const outcome of ["sign-in", "approval", "withdrawal", "manual", "race", "declined", "switch", "paid", "external"] as const) {
    await test(`community request · ${outcome} while waiting on an invite`, async () => {
      const before = location.href;
      const globals = window as any;
      const runtime = globals.__ARX_RUNTIME__;
      const member = session("request-" + outcome);
      const reads = () => pending.filter(p => p.kind === "fetchCommunityLanding");
      const offer = (state: string) => ({
        ok: true, available: true, signed_in: true, gate: "request_access", events: [], plans: [],
        community: { name: "Swim", slug: "swim", id: "swim", member_count: 1, courses: [] },
        viewer: { state, can_request_again: false },
      });
      const button = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>(".cl-card button"))
        .find(b => b.textContent === label);
      let emit: (() => void) | undefined;
      let result: unknown = { join_request_status: "pending", can_enter_community: false };
      globals.__ARX_RUNTIME__ = { VITE_CONVEX_URL: "https://fixture.invalid" };
      globals.fixtureWatch = (name: string, args: any) => {
        assert(name === "communityAccessQueries:getMyCommunityAccessBySlug" && args.authSubject === member.user.id
          && args.communitySlug === "swim", "watch was not scoped to this member and group");
        return { localQueryResult: () => result, onUpdate: (fn: () => void) => { emit = fn; return () => {}; } };
      };
      try {
        if (outcome === "external") {
          history.replaceState(null, "", "/c/swim");
          const external = (state: string) => ({ ...offer(state), gate: "checkout", paid_joins_closed: true });
          flushSync(() => root.render(<WebCommunityLandingPage communitySlug="swim" session={member} />));
          await tick();
          reads()[0].resolve(external("visitor"));
          await tick();
          assert(emit && button("Check access again") && document.querySelector('.cl-card a[href="/settings/account"]'),
            "a signed-in buyer waiting on the seller had no recovery path");
          button("Check access again")!.click();
          await tick();
          reads().at(-1)!.reject(new Error("offline"));
          await tick();
          assert(document.querySelector(".cl-card [role=alert]") && button("Check access again"), "missing retry");
          button("Check access again")!.click();
          await tick();
          reads().at(-1)!.resolve(external("visitor"));
          await tick();
          assert(document.querySelector(".cl-card [role=status]")?.textContent?.includes("Still waiting"), "silent recheck");
          result = { can_enter_community: true };
          emit!();
          await tick();
          assert(reads().length === 4 && !button("Open community"), "live signal bypassed the membership read");
          reads().at(-1)!.resolve(external("member"));
          await tick();
          assert(button("Open community") && !button("Check access again"), "access failed to refresh");
          assert(!pending.some(p => ["joinCommunityFromLanding", "startCommunityLandingCheckout"].includes(p.kind)), "payment repeated");
          return;
        }
        if (outcome === "sign-in") {
          history.replaceState(null, "", "/c/swim?ref=invite");
          flushSync(() => root.render(<WebCommunityLandingPage communitySlug="swim" session={null} />));
          await tick();
          reads()[0].resolve({ ...offer("visitor"), signed_in: false, viewer: null });
          await tick();
          const link = document.querySelector<HTMLAnchorElement>(".cl-card a.cl-primary");
          const login = new URL(link!.href);
          const back = login.searchParams.get("returnTo");
          assert(login.pathname === "/login" && back === "/c/swim?ref=invite&intent=join", "sign-in lost the request destination");
          history.replaceState(null, "", back!);
          flushSync(() => root.render(<WebCommunityLandingPage communitySlug="swim" session={member} sessionCheckPending />));
          await tick();
          reads()[1].resolve(offer("visitor"));
          await tick();
          const joins = () => pending.filter(p => p.kind === "joinCommunityFromLanding");
          assert(!joins().length && !emit, "request started before sign-in finished");
          flushSync(() => root.render(<WebCommunityLandingPage communitySlug="swim" session={member} />));
          await tick();
          assert(joins().length === 1 && joins()[0].args === member, "missing or misdirected request");
          assert(location.search === "?ref=invite", "join intent remained after sign-in");
          result = { can_enter_community: true };
          joins()[0].resolve({ outcome: "approval_pending" });
          await tick();
          assert(emit && reads().length === 3 && !button("Open community"), "missed the first live decision");
          reads()[2].resolve(offer("member"));
          await tick();
          assert(button("Open community") && joins().length === 1, "first approval did not resolve exactly one request");
          return;
        }
        history.replaceState(null, "", "/c/swim?ref=invite&intent=join#details");
        flushSync(() => root.render(<WebCommunityLandingPage communitySlug="swim" session={member} />));
        await tick();
        reads()[0].resolve(offer("pending"));
        await tick();
        assert(button("Cancel request") && reads().length === 1, "pending request was not stable");
        if (outcome === "withdrawal") {
          button("Cancel request")!.click();
          await tick();
          pending.find(p => p.kind === "cancelCommunityJoinRequestFromLanding")!.resolve({});
          await tick();
          reads().at(-1)!.resolve(offer("visitor"));
          await tick();
          assert(!pending.some(p => p.kind === "joinCommunityFromLanding"), "withdrawing a request automatically submitted it again");
          assert(button("Request access"), "cancel did not restore the request button");
          assert(location.search === "?ref=invite" && location.hash === "#details", "reload can repeat the join");
        } else if (outcome === "manual") {
          button("Check status")!.click();
          await tick();
          reads().at(-1)!.resolve(offer("pending"));
          await tick();
          assert(document.querySelector(".cl-card [role=status]")?.textContent?.includes("Still waiting"), "unchanged status was silent");
          button("Check status")!.click();
          await tick();
          reads().at(-1)!.reject(new Error("offline"));
          await tick();
          assert(document.querySelector(".cl-card [role=alert]") && button("Check status"), "no retry on read failure");
          button("Check status")!.click();
          await tick();
          reads().at(-1)!.resolve(offer("member"));
          await tick();
          assert(button("Open community"), "manual status check did not open an approved invite");
        } else if (outcome === "race") {
          button("Check status")!.click();
          await tick();
          result = { can_enter_community: true };
          emit!();
          await tick();
          assert(reads().length === 3, "decision lost behind a manual check");
          reads()[1].reject(new Error("stale"));
          await tick();
          assert(!document.querySelector(".cl-card [role=alert]") && button("Checking…")?.disabled, "stale check overrode a fresh check");
          reads()[2].resolve(offer("member"));
          await tick();
          assert(button("Open community"), "fresh decision lost");
        } else if (outcome === "paid") {
          result = { join_request_status: "pending", entry_policy: "paid_subscription" };
          emit!();
          await tick();
          assert(reads().length === 2, "missed the new entry policy");
          reads()[1].resolve({ ...offer("visitor"), gate: "checkout" });
          await tick();
          assert(document.body.textContent?.includes("Paid joining paused") && !button("Cancel request"), "stale free request");
        } else {
          assert(emit, "no live decision while the member waits");
          result = outcome === "declined" ? { join_request_status: "denied" } : { can_enter_community: true };
          emit!();
          await tick();
          assert(reads().length === 2 && !button("Open community"), "decision must recheck the current offer");
          if (outcome === "switch") {
            flushSync(() => root.render(<WebCommunityLandingPage communitySlug="swim" session={session("other")} />));
            await tick();
            reads().at(-1)!.resolve(offer("visitor"));
            await tick();
          }
          reads()[1].resolve(offer(outcome === "declined" ? "denied" : "member"));
          await tick();
          if (outcome === "switch") assert(!button("Open community") && button("Request access"), "wrong account opened");
          else if (outcome === "declined") assert(document.body.textContent?.includes("Not this time"), "decline missing");
          else assert(button("Open community"), "approved applicant still waiting");
        }
        assert(!pending.some(p => ["joinCommunityFromLanding", "startCommunityLandingCheckout"].includes(p.kind)), "automatic resubmission");
      } finally {
        delete globals.fixtureWatch;
        globals.__ARX_RUNTIME__ = runtime;
        history.replaceState(null, "", before);
      }
    });
  }
  for (const intent of ["member", "join", "saved-plan"]) {
    await test("outside buyer returns · " + intent, async () => {
      const before = location.href;
      const app = "app_" + "9".repeat(20);
      const writes = () => pending.filter(p => ["joinCommunityFromLanding", "startCommunityLandingCheckout"].includes(p.kind));
      try {
        const params = new URLSearchParams({ app, plan: "cris", period: "monthly" });
        if (intent !== "saved-plan") params.set("intent", intent);
        history.replaceState(null, "", "/c/swim?" + params);
        flushSync(() => root.render(<WebCommunityLandingPage communitySlug="swim" session={session("buyer")} />));
        await tick();
        pending.find(p => p.kind === "fetchCommunityLanding")!.resolve({
          ok: true, available: true, signed_in: true, gate: "join", events: [], plans: [],
          community: { name: "Swim", slug: "swim", member_count: 1, courses: [] },
          viewer: { state: "visitor", can_rejoin_on_app: true },
          return_app: { app_id: app, name: "Swim Club", url: "https://join.swim.example" },
        });
        await tick();
        const button = Array.from(document.querySelectorAll<HTMLButtonElement>(".cl-page button"))
          .find(b => b.textContent === "Return to community");
        assert(button && !writes().length, "return must be offered and voluntary");
        button!.click();
        await tick();
        assert(writes().length === 1 && writes()[0].kind === "joinCommunityFromLanding", "return started checkout or repeated");
        if (intent === "member") {
          writes()[0].resolve({ outcome: "paid_plan_required" });
          await tick();
          assert(document.body.innerText.includes("Check access again") && writes().length === 1, "stale grant must not start a purchase");
        }
      } finally {
        history.replaceState(null, "", before);
      }
    });
  }
  for (const scenario of ["paid", "member", "canceled", "campaign sign-in canceled", "missing", "period", "callback", "closed"] as const) {
    await test("founder site · " + scenario, async () => {
      const before = location.href;
      const site = "https://join.swim.example";
      const callback = site + "/welcome";
      const appId = "app_" + "7".repeat(20);
      const offer = { key: "studio", title: "Studio", price: "$97", billing_period: "monthly",
        checkout_url: location.origin + "/c/swim?plan=studio&period=monthly" };
      const app = connect({
        community: "swim", apiOrigin: location.origin,
        location: Object.assign(new URL(site + "/pricing?utm_source=youtube"), { assign() {} }) as unknown as Location,
        fetch: async () => Response.json({ client_id: appId, community: { slug: "swim", name: "Swim" },
          web_origin: location.origin, redirect_urls: [callback], scopes: ["member:read"],
          admission: { entry: "paid", selling: true, plans: [offer] } }),
      });
      const loadOffer = async (link: URL, member = false) => {
        history.replaceState(null, "", link);
        flushSync(() => root.render(<WebCommunityLandingPage key={link.href} communitySlug="swim" session={member ? session("buyer") : null} />));
        await tick();
        pending.filter(p => p.kind === "fetchCommunityLanding").at(-1)!.resolve({
          ok: true, available: true, signed_in: member, gate: "checkout", events: [], guide: {},
          community: { name: "Swim", slug: "swim", member_count: 12, courses: [] },
          public_redirect_urls: [scenario === "callback" ? site + "/different" : callback],
          return_app: scenario === "campaign sign-in canceled" ? null : { app_id: appId, url: site, name: "Swim Club" },
          viewer: member ? { state: "member", has_paid_subscription: true } : null,
          paid_joins_closed: scenario === "closed",
          plans: scenario === "closed" ? [] : [
            { plan: null, title: "Basic", price: "$20", billing_period: "monthly", includes: [], label: "Join $20/month" },
            { plan: "studio", title: offer.title, price: offer.price, billing_period: "monthly", includes: [], label: "Join $97/month" },
          ],
        });
        await tick();
      };
      const card = () => document.querySelector<HTMLElement>(".cl-card")!;
      const checkouts = () => pending.filter(p => p.kind === "startCommunityLandingCheckout");
      try {
        if (scenario === "campaign sign-in canceled") {
          const auth = await app.signIn();
          assert(auth.searchParams.get("utm_source") === "youtube", "sign-in lost campaign");
          assert(rememberAuthorization(appId, "swim", auth.pathname + auth.search), "sign-in was not saved");
          await loadOffer(new URL("/c/swim?checkout=canceled&app=" + appId, location.origin));
          const back = document.querySelector<HTMLAnchorElement>("#membership a[referrerpolicy=no-referrer]");
          assert(back?.href === callback + "?error=access_denied&state=" + auth.searchParams.get("state"),
            "campaign broke sign-in-first cancellation");
          assert(!checkouts().length, "cancellation repeated checkout");
          return;
        }
        const link = await app.join({ plan: offer.key, returnTo: "/home", continuation: { draft: "Private" } });
        if (scenario === "missing") link.searchParams.set("plan", "retired");
        if (scenario === "period") link.searchParams.set("period", "annual");
        await loadOffer(link);
        assert(!checkouts().length, "opened checkout without a click");
        if (scenario === "callback") {
          assert(card().textContent?.includes("Couldn’t connect") && !card().querySelector("button"), "unregistered callback accepted");
          return;
        }
        assert(!location.hash && !location.href.includes("code_challenge"), "public handoff was not scrubbed");
        if (scenario === "missing" || scenario === "period" || scenario === "closed") {
          assert(card().textContent?.includes(scenario === "closed" ? "Already purchased?" : "no longer available") &&
            !card().querySelector("button"), "silently offered a different price");
          return;
        }
        if (scenario === "member" || scenario === "canceled") {
          const back = new URL(location.href);
          if (scenario === "canceled") back.searchParams.set("checkout", "canceled");
          await loadOffer(back, scenario === "member");
          assert(!checkouts().length, "return opened another checkout");
        }
        if (scenario === "canceled") {
          const back = document.querySelector<HTMLAnchorElement>("#membership a[referrerpolicy=no-referrer]");
          const returnUrl = new URL(back!.href);
          assert(returnUrl.origin + returnUrl.pathname === callback && returnUrl.searchParams.get("error") === "access_denied" &&
            returnUrl.searchParams.get("state") === new URLSearchParams(link.hash.split("?")[1]).get("state") &&
            !returnUrl.searchParams.has("code"), "cancel lost the original website");
        }
        if (scenario === "member") {
          assert(card().querySelector('a[href="/c/swim/settings"]'), "existing payer has no plan management path");
          const next = card().querySelector<HTMLAnchorElement>("a.cl-primary");
          assert(next?.pathname === "/oauth/authorize" && next.textContent?.includes("Continue sign-in") &&
            new URLSearchParams(next.search).get("redirect_uri") === callback &&
            !next.href.includes("Private"), "lost the registered sign-in return");
          return;
        }
        assert(card().querySelector("label.is-on")?.textContent?.includes("Studio"), "wrong offer selected");
        card().querySelector<HTMLButtonElement>("button.cl-primary")!.click();
        await tick();
        const started = checkouts()[0]?.args;
        assert(checkouts().length === 1 && started.plan === "studio" && started.billingPeriod === "monthly" &&
          started.appId === appId && started.communitySlug === "swim", "wrong checkout started");
      } finally {
        sessionStorage.removeItem(OAUTH_JOIN_RETURN_STORAGE_KEY);
        sessionStorage.removeItem("polynet.pkce.tx.v1:swim");
        history.replaceState(null, "", before);
      }
    });
  }
  for (const gate of ["join", "request_access", "checkout"] as const) {
    await test(`community page · ${gate} uses the public offer in both themes`, async () => {
      const before = location.href;
      const key = "polynet.public-theme";
      const saved = localStorage.getItem(key);
      try {
        history.replaceState(null, "", "/c/swim?ref=invite");
        localStorage.setItem(key, "light");
        flushSync(() => root.render(<WebCommunityLandingPage communitySlug="swim" session={null} />));
        await tick();
        pending.find(p => p.kind === "fetchCommunityLanding")!.resolve({
          ok: true, available: true, signed_in: false, gate, events: [], plans: [], guide: {},
          community: {
            name: "Swim", slug: "swim", member_count: 12, banner_url: "/favicon.svg",
            about: "Swim together.\n\nMembership is $29 a month.",
            courses: [{ title: "Start here", lessons: 3, summary: "First session", banner_url: "/apple-touch-icon.png" }],
          },
        });
        await tick();
        const offer = document.querySelector<HTMLElement>(".cl-offer")!;
        const card = offer.querySelector(".cl-card")!;
        assert(offer.querySelectorAll(".offer-slides button").length === 2, "missing gallery slides");
        offer.querySelector<HTMLButtonElement>('[aria-label="Next slide"]')!.click();
        await tick();
        assert(offer.querySelector(".offer-slide-cover") && offer.querySelector('[aria-label="Start here"][aria-pressed="true"]'), "course image missing");
        offer.querySelector<HTMLButtonElement>(".offer-map-open")!.click();
        await tick();
        assert(offer.querySelector("dialog[open] svg"), "map did not open");
        offer.querySelector<HTMLButtonElement>("dialog button")!.click();
        await tick();
        assert(!offer.querySelector("dialog[open]"), "map did not close");
        assert(offer.hasAttribute("data-light"), "ignored public light preference");
        offer.querySelector<HTMLButtonElement>(".offer-theme")!.click();
        await tick();
        assert(!offer.hasAttribute("data-light") && localStorage.getItem(key) === "dark", "theme did not switch");
        const join = card.querySelector<HTMLAnchorElement>("a.cl-primary");
        if (gate === "checkout") {
          assert(!join && card.textContent?.includes("Paid joining paused"), "paused checkout offered a purchase");
          assert(!offer.textContent?.includes("$29"), "paused price appeared in about");
        } else {
          assert(join?.textContent === (gate === "join" ? "Join community" : "Request access"), "wrong visitor action");
          assert(new URL(join!.href).searchParams.get("returnTo") === "/c/swim?ref=invite&intent=join", "join lost return path");
          assert(card.textContent?.includes("1 course · 3 lessons"), "course total missing");
          assert(!offer.textContent?.includes("Coming up"), "empty events section");
        }
        offer.querySelector<HTMLElement>(".offer-courses summary")!.click();
        assert(offer.querySelector("details[open] p")?.textContent === "First session", "course summary missing");
        assert(!pending.some(p => p.kind === "startCommunityLandingCheckout" || p.kind === "joinCommunityFromLanding"), "preview changed membership");
      } finally {
        if (saved === null) localStorage.removeItem(key);
        else localStorage.setItem(key, saved);
        history.replaceState(null, "", before);
      }
    });
  }
  for (const gate of ["join", "checkout"] as const) {
    await test(`member billing · existing payment on a ${gate} offer goes to recovery after sign-in`, async () => {
      const before = location.href;
      try {
        history.replaceState(null, "", "/c/swim?intent=join");
        flushSync(() => root.render(<WebCommunityLandingPage communitySlug="swim" session={session("buyer")} />));
        await tick();
        pending.find(p => p.kind === "fetchCommunityLanding")!.resolve({
          ok: true, community: { name: "Swim", slug: "swim", courses: [], member_count: 1 },
          plans: [], events: [], gate, available: true, signed_in: true, viewer: { state: "visitor", has_paid_subscription: true },
        });
        await tick();
        const recovery = document.querySelector<HTMLAnchorElement>(".cl-card a.cl-primary");
        assert(recovery?.pathname === "/settings/billing", "no way to recover the original subscription");
        assert(!pending.some(p => ["joinCommunityFromLanding", "startCommunityLandingCheckout"].includes(p.kind)), "a returning payer started a new join");
      } finally {
        history.replaceState(null, "", before);
      }
    });
  }
  for (const status of ["not_found", "expired", "refunded", "inactive"] as const) {
    await test(`checkout return · ${status} has a distinct recovery path`, async () => {
      const before = location.href;
      const checkout = "chk_" + "a".repeat(32);
      const path = `/c/swim?checkout=${checkout}&plan=pro&intent=join`;
      try {
        history.replaceState(null, "", path);
        flushSync(() => root.render(<WebCommunityLandingPage communitySlug="swim" session={session("buyer")} />));
        await tick();
        pending.find(p => p.kind === "fetchCommunityLanding")!.resolve({
          ok: true, community: { name: "Swim", slug: "swim", courses: [], member_count: 1 },
          plans: [], events: [], gate: "join", available: true, signed_in: true, viewer: { state: "visitor" },
        });
        await tick();
        const checks = () => pending.filter(p => p.kind === "finishCommunityLandingCheckout");
        assert(!document.querySelector(".cl-card button"), "offered another action while checking");
        checks()[0].resolve({ status });
        await tick();
        const card = document.querySelector(".cl-card")!;
        if (status === "not_found") {
          assert(card.textContent?.includes("Don’t pay again") && !card.textContent?.includes("Try again"), "unmatched purchase suggested repayment");
          const signIn = card.querySelector<HTMLAnchorElement>("a.cl-primary")!;
          assert(new URL(signIn.href).searchParams.get("returnTo") === path, "lost purchase on account change");
          card.querySelector<HTMLButtonElement>("button")!.click();
          await tick();
          assert(checks().length === 2, "recheck did not retry finalization");
          checks()[1].resolve({ status: "joined" });
          await tick();
          assert(document.body.textContent?.includes("You're in"), "verified checkout did not finish");
        } else if (status === "refunded" || status === "inactive") {
          assert(!card.querySelector("button") && !card.textContent?.includes("Try again"), "paid return offered another purchase");
          assert(card.querySelector('a[href="mailto:support@polynet.ai"]'), "no help with a completed payment");
          const billing = card.querySelector('a[href="/settings/billing"]');
          if (status === "refunded") {
            assert(card.textContent?.includes("Payment refunded") && !billing, "unclaimed refund did not explain the payment");
          } else {
            assert(billing && !card.textContent?.includes("refunded"), "inactive checkout promised a refund or hid Billing");
          }
        } else {
          assert(card.textContent?.includes("Try again"), "expired checkout cannot restart");
          card.querySelector<HTMLButtonElement>("button")!.click();
          await tick();
          assert(location.search.includes("plan=pro") && !location.search.includes("checkout="), "restart lost offer");
        }
        assert(!pending.some(p => ["joinCommunityFromLanding", "startCommunityLandingCheckout"].includes(p.kind)), "return started a second join");
      } finally {
        history.replaceState(null, "", before);
      }
    });
  }
  return results;
};

function ProfileVisual({
  phase,
  imageUrl,
}: {
  phase: "loading" | "ready" | "error";
  imageUrl: string | null;
}) {
  const [cloudProfile, setCloudProfile] = useState<any>(null);
  const ui = useWebProfileSettingsUiController({
    profileStorageUserId: "visual-fixture",
    initialProfileDraft: { name: "", handle: "", bio: "" },
    session: session("visual-fixture"),
    cloudProfile,
  });
  useEffect(() => {
    ui.setProfileLoadStatus(phase);
    if (phase === "ready") {
      const row = {
        ...profile,
        user_id: "visual-fixture",
        avatar_url: imageUrl,
      };
      setCloudProfile(row);
      ui.applyLoadedProfileToLocal(row);
    }
  }, [phase, imageUrl]);
  return (
    <main
      className="settings-panel"
      style={{ width: "100%", minHeight: "100vh", padding: 40 }}
    >
      <div style={{ width: 760, margin: "0 auto" }}>
        <SettingsPageHead
          title="Profile"
          status={
            <SettingsSaveStatus
              loading={Boolean(!cloudProfile && (ui.profileLoadStatus === "idle" || ui.profileLoadStatus === "loading"))}
              saving={ui.isSavingProfile}
              dirty={ui.profileNeedsSave}
              error={ui.profileSaveError ?? (ui.profileLoadStatus === "error" ? "Couldn't load your profile" : null)}
            />
          }
        />
        <WebProfileSettingsSection
          {...ui}
          session={session("visual-fixture")}
          cloudProfile={cloudProfile}
          handleProfileAvatarDrop={() => {}}
          handleProfileAvatarUpload={() => {}}
          getInitials={() => "AD"}
          onRemoveProfileAvatar={() => ui.setProfileAvatarUrl(null)}
          saveProfileToCloud={async () => false}
          reloadProfile={() => {}}
        />
        <div
          style={{
            display: "flex",
            gap: 16,
            marginTop: 32,
            alignItems: "center",
          }}
        >
          <UserAvatar
            name="Ada"
            imageUrl={imageUrl}
            className="proof-avatar"
            style={{ width: 48, height: 48, borderRadius: "50%" }}
            fallbackStyle={{ backgroundColor: "yellow", width: 48, height: 48 }}
          />
          <span>Shared avatar loading fixture · no external account data</span>
        </div>
      </div>
    </main>
  );
}
(window as any).showLoadingVisual = (
  phase: "loading" | "ready" | "error",
  imageUrl: string | null,
) => {
  flushSync(() =>
    root.render(<ProfileVisual phase={phase} imageUrl={imageUrl} />),
  );
};

if (new URLSearchParams(window.location.search).has("events-preview")) {
  (window as any).showEventsAgendaVisual();
}
