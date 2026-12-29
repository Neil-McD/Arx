// A community's landing page, /c/<slug> (Neil, Nov 13; mock: "Community
// landing page"). It replaces sending visitors to the community's site: the
// page sells the community and lets people in, right here in the app. Every
// section comes from what the community already has, and an empty one is left
// out. The join card is the only thing that acts: Join (open), Ask to join
// (approval), or a plan, paid cash first (Stripe, then one sign-in).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConnectedMemberEntry } from "./ConnectedMemberEntry";
import { CommunityAvatar } from "../../../../shared/CommunityAvatar";
import { StableFramedMedia } from "../../../../shared/StableFramedMedia";
import { UserAvatar } from "../../../../shared/UserAvatar";
import type { SignInMethod } from "../../../../shared/signInMethod";
import {
  cancelCommunityJoinRequestFromLanding,
  fetchCommunityLanding,
  finishCommunityLandingCheckout,
  joinCommunityFromLanding,
  recordCommunityLandingVisit,
  startCommunityLandingCheckout,
  type CommunityLandingPage,
  type CommunityLandingPlan,
} from "../../../../shared/cloudCommunityLandingGateway";
import {
  OAUTH_JOIN_RETURN_STORAGE_KEY,
  buildOnboardingUrlForCommunityReturn,
  sanitizeOAuthAuthorizeReturnPath,
} from "../../../../shared/webAppRouteState";
import {
  buildPolynetOutboundAppUrl,
  captureDistributionAttributionFromLocation,
} from "../../../../shared/distributionAttribution";
import "./WebCommunityLandingPage.css";

type Props = {
  communitySlug: string;
  session: unknown | null;
  sessionCheckPending?: boolean;
};

type Phase =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "paid_signed_out" }
  | { kind: "finishing" }
  | { kind: "joined" }
  // Stripe hasn't confirmed yet after a minute: the payment may still go
  // through, so nothing is promised; they can check again.
  | { kind: "still_confirming" }
  // Stripe says this checkout didn't complete (expired or not paid).
  | { kind: "checkout_expired" }
  | { kind: "checkout_unmatched" };

const CHECKOUT_SECRET_KEY = (sessionId: string) => `polynet.checkout.${sessionId}`;
const VISITOR_KEY = "polynet.visitor";

function readStored(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}
function writeStored(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch { /* private window: the email match still claims the payment */ }
}

function visitorKey(): string {
  const existing = readStored(VISITOR_KEY);
  if (existing && /^[A-Za-z0-9_-]{16,64}$/.test(existing)) return existing;
  const fresh = (crypto.randomUUID?.() ?? `${Date.now()}${Math.random()}`).replace(/[^A-Za-z0-9]/g, "").slice(0, 32).padEnd(16, "0");
  writeStored(VISITOR_KEY, fresh);
  return fresh;
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? "") + (words[1]?.[0] ?? "")).toUpperCase() || "·";
}

function eventDay(iso: string): { weekday: string; day: string; time: string } {
  const at = new Date(iso);
  return {
    weekday: at.toLocaleDateString(undefined, { weekday: "short" }).toUpperCase(),
    day: String(at.getDate()),
    time: at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
  };
}

// What went wrong, in the page's own words (the server's codes).
function joinErrorText(error: unknown, name: string): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (message.includes("community_user_blocked")) return `You can't join ${name}.`;
  if (message.includes("approval_required")) return `You need to be approved to join ${name} before upgrading.`;
  if (message.includes("plan_unavailable") || message.includes("price_point")) return "That plan isn't on sale any more. Choose another.";
  if (message.includes("checkout_unavailable") || message.includes("temporarily_unavailable")) return "Checkout is busy right now. Try again in a minute.";
  if (message.includes("already")) return "You're already in.";
  if (message.includes("account_setup")) return `Finish setting up your Polynet account to join ${name}.`;
  return "That didn't work. Try again.";
}

function planPrice(plan: CommunityLandingPlan): string {
  return `${plan.price}/${plan.billing_period === "annual" ? "year" : "month"}`;
}

function loginHref(returnTo: string, method?: SignInMethod): string {
  return `/login?returnTo=${encodeURIComponent(returnTo)}${method ? `&with=${method}` : ""}`;
}

// The choice is made here, on the community's own page, so nobody has to make
// it on a page that doesn't say where they are.
export function SignInChoices(props: { returnTo: string }) {
  return (
    <>
      <a className="cl-primary cl-google" href={loginHref(props.returnTo, "google")}>
        <GoogleMark />Continue with Google
      </a>
      <a className="cl-secondary cl-email" href={loginHref(props.returnTo, "email")}>Continue with email</a>
    </>
  );
}

function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

function joinReturnPath(slug: string): string {
  const params = new URLSearchParams(window.location.search);
  params.set("intent", "join");
  return `/c/${slug}?${params.toString()}`;
}

export function selectInitialLandingPlanIndex(
  plans: readonly Pick<CommunityLandingPlan, "plan" | "billing_period">[],
  requestedPlan: string | null | undefined,
  requestedPeriod?: string | null | undefined,
): number {
  if (!plans.length) return 0;
  const planKey = String(requestedPlan ?? "").trim().toLowerCase();
  const period = String(requestedPeriod ?? "").trim().toLowerCase();
  if (planKey && planKey !== "member") {
    const exactTier = plans.findIndex((item) => item.plan === planKey);
    if (exactTier >= 0) return exactTier;
  }
  if (period === "annual" || period === "monthly") {
    const matchingBase = plans.findIndex(
      (item) => item.plan === null && item.billing_period === period,
    );
    if (matchingBase >= 0) return matchingBase;
  }
  if (planKey === "member") {
    const base = plans.findIndex((item) => item.plan === null);
    if (base >= 0) return base;
  }
  return 0;
}

export function WebCommunityLandingPage(props: Props) {
  // Existing customers never mount checkout, purchase recovery or automatic joining.
  const search = new URLSearchParams(window.location.search);
  if (search.getAll("intent").includes("member")) {
    return <ConnectedMemberEntry {...props} search={search} />;
  }
  return <CommunityOffer {...props} />;
}

function CommunityOffer(props: Props) {
  const slug = props.communitySlug.toLowerCase();
  const [page, setPage] = useState<CommunityLandingPage | null | "missing" | "unreachable">(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const [planIndex, setPlanIndex] = useState(0);
  const [aboutOpen, setAboutOpen] = useState(false);
  // Bumped by "Check again" to re-run the finish after a slow confirmation.
  const [finishAttempt, setFinishAttempt] = useState(0);
  const autoActed = useRef(false);

  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const initialCheckoutParam = params.get("checkout");
  const [returnSessionId, setReturnSessionId] = useState<string | null>(
    initialCheckoutParam && /^chk_[a-f0-9]{32}$/.test(initialCheckoutParam) ? initialCheckoutParam : null,
  );
  const intent = params.get("intent");
  const requestedPlan = params.get("plan");
  const requestedPeriod = params.get("period");
  const appParam = params.get("app")?.trim() ?? "";
  const requestedAppId = /^app_[a-f0-9]{20}$/.test(appParam) ? appParam : null;
  const initializedPlanSelection = useRef(false);
  const postJoinTimerRef = useRef<number | null>(null);

  const oauthReturnPath = useMemo(() => {
    if (!requestedAppId) return null;
    try {
      const raw = window.sessionStorage.getItem(OAUTH_JOIN_RETURN_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { appId?: string; path?: string; savedAt?: number };
      if (!parsed || parsed.appId !== requestedAppId) return null;
      if (typeof parsed.savedAt === "number" && Date.now() - parsed.savedAt > 30 * 60_000) return null;
      return sanitizeOAuthAuthorizeReturnPath(parsed.path, requestedAppId);
    } catch {
      return null;
    }
  }, [requestedAppId]);

  const clearPostJoinTimer = useCallback(() => {
    if (postJoinTimerRef.current !== null) {
      window.clearTimeout(postJoinTimerRef.current);
      postJoinTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearPostJoinTimer(), [clearPostJoinTimer]);

  const clearStoredOAuthReturn = useCallback(() => {
    try {
      window.sessionStorage.removeItem(OAUTH_JOIN_RETURN_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await fetchCommunityLanding(props.session, slug, { appId: requestedAppId });
      setPage(next ?? "missing");
      return next;
    } catch {
      setPage((current) => (current && typeof current === "object" ? current : "unreachable"));
      return null;
    }
  }, [props.session, slug, requestedAppId]);

  useEffect(() => {
    captureDistributionAttributionFromLocation(slug);
  }, [slug]);

  useEffect(() => { void load(); }, [load]);

  const data = page && typeof page === "object" ? page : null;

  useEffect(() => {
    initializedPlanSelection.current = false;
  }, [slug, requestedPlan, requestedPeriod]);

  useEffect(() => {
    if (!data || initializedPlanSelection.current || data.plans.length === 0) return;
    initializedPlanSelection.current = true;
    setPlanIndex(selectInitialLandingPlanIndex(data.plans, requestedPlan, requestedPeriod));
  }, [data, requestedPlan, requestedPeriod]);

  useEffect(() => {
    if (data) document.title = `${data.community.name} · Polynet`;
  }, [data?.community.name]);

  // A visit, for the founder's Analytics (not members, not the owner).
  const countedVisit = useRef(false);
  useEffect(() => {
    if (props.sessionCheckPending) return;
    if (!data || countedVisit.current || data.is_owner || data.viewer?.state === "member") return;
    countedVisit.current = true;
    void recordCommunityLandingVisit(slug, visitorKey()).catch(() => undefined);
  }, [data, props.sessionCheckPending, slug]);

  const returnApp = data?.return_app ?? null;
  const openCommunity = useCallback(() => {
    clearPostJoinTimer();
    clearStoredOAuthReturn();
    window.location.assign(`/c/${encodeURIComponent(slug)}/home`);
  }, [clearPostJoinTimer, clearStoredOAuthReturn, slug]);
  const openAfterJoin = useCallback(() => {
    clearPostJoinTimer();
    if (oauthReturnPath) {
      clearStoredOAuthReturn();
      window.location.assign(oauthReturnPath);
      return;
    }
    if (returnApp?.url) {
      window.location.assign(returnApp.url);
      return;
    }
    openCommunity();
  }, [clearPostJoinTimer, clearStoredOAuthReturn, oauthReturnPath, openCommunity, returnApp?.url]);
  const scheduleOpenAfterJoin = useCallback(
    (defaultDelayMs: number) => {
      clearPostJoinTimer();
      const delayMs = oauthReturnPath || returnApp?.url ? 1800 : defaultDelayMs;
      postJoinTimerRef.current = window.setTimeout(() => {
        postJoinTimerRef.current = null;
        openAfterJoin();
      }, delayMs);
    },
    [clearPostJoinTimer, oauthReturnPath, openAfterJoin, returnApp?.url],
  );

  // Back from Stripe: wait until auth bootstrap finishes; signed out, the card
  // asks them to sign in; signed in, the membership finishes, then in.
  useEffect(() => {
    if (!returnSessionId || !data || props.sessionCheckPending) return;
    if (!props.session) { setPhase({ kind: "paid_signed_out" }); return; }
    let cancelled = false;
    setPhase({ kind: "finishing" });
    const secret = readStored(CHECKOUT_SECRET_KEY(returnSessionId));
    const tryFinish = async (attempt: number) => {
      try {
        const result = await finishCommunityLandingCheckout(props.session, { communitySlug: slug, sessionId: returnSessionId, buyerSecret: secret });
        if (cancelled) return;
        if (result.status === "joined") {
          writeStored(CHECKOUT_SECRET_KEY(returnSessionId), null);
          setPhase({ kind: "joined" });
          scheduleOpenAfterJoin(900);
          return;
        }
        if (result.status === "pending") {
          if (attempt < 30) { window.setTimeout(() => { if (!cancelled) void tryFinish(attempt + 1); }, 2000); return; }
          setPhase({ kind: "still_confirming" });
          return;
        }
        setPhase({ kind: result.status === "expired" ? "checkout_expired" : "checkout_unmatched" });
      } catch {
        if (cancelled) return;
        if (attempt < 30) window.setTimeout(() => { if (!cancelled) void tryFinish(attempt + 1); }, 2000);
        else setPhase({ kind: "still_confirming" });
      }
    };
    void tryFinish(0);
    return () => {
      cancelled = true;
      clearPostJoinTimer();
    };
  }, [returnSessionId, Boolean(data), props.session, props.sessionCheckPending, slug, scheduleOpenAfterJoin, clearPostJoinTimer, finishAttempt]);

  const join = useCallback(async () => {
    if (!data || props.sessionCheckPending) return;
    if (!props.session) {
      window.location.assign(loginHref(joinReturnPath(slug)));
      return;
    }
    setPhase({ kind: "busy" }); setError(null);
    try {
      await joinCommunityFromLanding(props.session, slug);
      const next = await load();
      if (next?.viewer?.state === "member") { setPhase({ kind: "joined" }); scheduleOpenAfterJoin(600); return; }
      setPhase({ kind: "idle" });
    } catch (joinError) {
      setError(joinErrorText(joinError, data.community.name));
      setPhase({ kind: "idle" });
    }
  }, [data, props.session, props.sessionCheckPending, slug, load, scheduleOpenAfterJoin]);

  const cancelRequest = useCallback(async () => {
    if (!props.session) return;
    setPhase({ kind: "busy" }); setError(null);
    try { await cancelCommunityJoinRequestFromLanding(props.session, slug); await load(); }
    catch (cancelError) { setError(joinErrorText(cancelError, data?.community.name ?? "")); }
    setPhase({ kind: "idle" });
  }, [props.session, slug, load, data?.community.name]);

  const checkout = useCallback(async (explicitPlan?: CommunityLandingPlan | null) => {
    if (!data || props.sessionCheckPending) return;
    const plan = explicitPlan ?? data.plans[planIndex] ?? data.plans[0];
    if (!plan) return;
    setPhase({ kind: "busy" }); setError(null);
    try {
      const started = await startCommunityLandingCheckout(props.session, {
        communitySlug: slug,
        billingPeriod: plan.billing_period === "annual" ? "annual" : "monthly",
        plan: plan.plan,
        appId: requestedAppId,
      });
      if (started.buyer_secret) writeStored(CHECKOUT_SECRET_KEY(started.session_id), started.buyer_secret);
      window.location.assign(started.checkout_url);
    } catch (checkoutError) {
      setError(joinErrorText(checkoutError, data.community.name));
      setPhase({ kind: "idle" });
    }
  }, [data, planIndex, props.session, props.sessionCheckPending, slug, requestedAppId]);

  // Signed in to join (intent=join): do it once they're back.
  useEffect(() => {
    if (initialCheckoutParam || autoActed.current || intent !== "join" || !data || !props.session) return;
    if (data.viewer?.state !== "visitor" || data.viewer.setup_required) return;
    if (data.gate !== "join" && data.gate !== "request_access") return;
    autoActed.current = true;
    void join();
  }, [initialCheckoutParam, intent, data, props.session, join]);

  if (page === null) return <div className="cl-page cl-loading" aria-busy="true" />;
  if (page === "missing" || page === "unreachable") {
    return (
      <div className="cl-page">
        <div className="cl-empty">
          <h1>{page === "missing" ? "Community not found" : "Couldn't reach Polynet"}</h1>
          <p>{page === "missing" ? "This community doesn't exist or isn't open any more." : "Check your connection and try again."}</p>
          {page === "unreachable" ? <button type="button" className="cl-primary" onClick={() => window.location.reload()}>Try again</button> : <a className="cl-secondary" href="/">Go to Polynet</a>}
        </div>
      </div>
    );
  }

  const c = data!.community;
  const viewer = data!.viewer;
  const hereNow = `/c/${slug}${window.location.search}`;
  const joinReturn = joinReturnPath(slug);
  const joinCard = renderJoinCard();
  const showOwnerNote = data!.is_owner && (!c.about || !c.banner_url || !c.one_liner);

  function renderJoinCard() {
    const d = data!;
    const name = d.community.name;
    const footer = d.terms_url ? (
      <p className="cl-fine">By joining you agree to the <a href={d.terms_url}>Terms</a>{d.privacy_url ? <> and <a href={d.privacy_url}>Privacy policy</a></> : null}.</p>
    ) : null;
    const signInLine = !d.signed_in ? <p className="cl-signin">Already a member? <a href={loginHref(hereNow)}>Sign in</a></p> : null;
    const errorLine = error ? <p className="cl-error" role="alert">{error}</p> : null;

    if (phase.kind === "joined") {
      const returningExternal = Boolean(oauthReturnPath || returnApp);
      const joinedNote = oauthReturnPath
        ? `Returning to finish signing in to ${returnApp?.name ?? "your app"}…`
        : returnApp
          ? `Returning to ${returnApp.name}…`
          : `Opening ${name}…`;
      return (
        <Card title="You're in" note={joinedNote}>
          {returningExternal ? (
            <button type="button" className="cl-secondary" onClick={openCommunity}>Stay in {name}</button>
          ) : null}
        </Card>
      );
    }
    if (phase.kind === "finishing" || (returnSessionId && phase.kind === "idle")) return <Card title={<><span className="cl-spin" aria-hidden="true" />Finishing your membership…</>} note="This takes a few seconds. You'll go straight in." />;
    if (phase.kind === "paid_signed_out") {
      return (
        <Card title="Almost there" note="Sign in with the email you paid with to finish joining. Your membership starts as soon as Stripe confirms the payment.">
          <SignInChoices returnTo={hereNow} />
        </Card>
      );
    }
    if (phase.kind === "still_confirming") {
      return (
        <Card title="Still confirming your payment" note="Stripe hasn't confirmed it yet. Your membership starts as soon as it does; your email receipt is the record.">
          <button type="button" className="cl-primary" onClick={() => setFinishAttempt((n) => n + 1)}>Check again</button>
        </Card>
      );
    }
    if (phase.kind === "checkout_unmatched") {
      return (
        <Card title="We couldn’t match this checkout" note="Your payment may have gone through. Don’t pay again. Sign in with the email you used at checkout or contact support with your receipt.">
          <a className="cl-primary" href={loginHref(hereNow, "email")}>Sign in with another email</a>
          <button type="button" className="cl-secondary" onClick={() => setFinishAttempt((n) => n + 1)}>Check again</button>
          <a className="cl-link" href="mailto:support@polynet.ai">Contact support</a>
        </Card>
      );
    }
    if (phase.kind === "checkout_expired") {
      return (
        <Card title="That checkout didn't complete" note="Stripe didn't finish this payment. You can start again.">
          <button
            type="button"
            className="cl-primary"
            onClick={() => {
              setReturnSessionId(null);
              setPhase({ kind: "idle" });
              const clean = new URLSearchParams(window.location.search);
              clean.delete("checkout");
              const qs = clean.toString();
              window.history.replaceState({}, "", `/c/${slug}${qs ? `?${qs}` : ""}`);
            }}
          >
            Try again
          </button>
        </Card>
      );
    }
    const normalizedRequestedPlan = String(requestedPlan ?? "").trim().toLowerCase();
    const requestedTierPlan =
      normalizedRequestedPlan && normalizedRequestedPlan !== "member"
        ? d.plans.find((plan) => plan.plan === normalizedRequestedPlan) ?? null
        : null;

    if (viewer?.state === "member") {
      // Existing free or approved member landing on a direct paid plan link (e.g.
      // from a connected app's Upgrade button): let them check out that tier directly.
      const canUpgradeDirectly = Boolean(
        requestedTierPlan &&
          !d.is_owner &&
          (viewer.can_upgrade_direct ?? !viewer.has_paid_subscription),
      );
      if (canUpgradeDirectly && requestedTierPlan) {
        return (
          <Card
            title={`Upgrade to ${requestedTierPlan.title}`}
            note={`You're already a member of ${name}. Upgrade your plan to unlock ${requestedTierPlan.title}.`}
          >
            <div className="cl-price">{requestedTierPlan.price}<span>/{requestedTierPlan.billing_period === "annual" ? "year" : "month"}</span></div>
            <button type="button" className="cl-primary" disabled={phase.kind === "busy" || props.sessionCheckPending} onClick={() => void checkout(requestedTierPlan)}>
              {phase.kind === "busy" ? "Opening checkout…" : props.sessionCheckPending ? "Checking…" : `Upgrade for ${planPrice(requestedTierPlan)}`}
            </button>
            <p className="cl-fine">You pay with Stripe. Cancel anytime.</p>
            {errorLine}
            {oauthReturnPath ? (
              <a className="cl-secondary" href={oauthReturnPath} onClick={clearStoredOAuthReturn}>
                Continue sign-in{returnApp ? ` to ${returnApp.name}` : ""}
              </a>
            ) : returnApp ? (
              <a className="cl-secondary" href={returnApp.url}>Return to {returnApp.name}</a>
            ) : (
              <button type="button" className="cl-secondary" onClick={openCommunity}>Open community</button>
            )}
          </Card>
        );
      }
      const wantsPlanChange = Boolean(
        requestedPlan && !d.is_owner && (d.gate === "checkout" || viewer.has_paid_subscription),
      );
      return (
        <Card
          title={d.is_owner ? "Your community" : wantsPlanChange ? "Change your plan" : "You're a member"}
          note={
            d.is_owner
              ? "This is the page people see when you share your link."
              : wantsPlanChange
                ? "You're already a member. Switch plans anytime from your community settings."
                : null
          }
        >
          {wantsPlanChange ? (
            <>
              <a className="cl-primary" href={`/c/${encodeURIComponent(slug)}/settings`}>Manage plan in Settings</a>
              {oauthReturnPath ? (
                <a className="cl-secondary" href={oauthReturnPath} onClick={clearStoredOAuthReturn}>
                  Continue sign-in{returnApp ? ` to ${returnApp.name}` : ""}
                </a>
              ) : returnApp ? (
                <a className="cl-secondary" href={returnApp.url}>Return to {returnApp.name}</a>
              ) : (
                <button type="button" className="cl-secondary" onClick={openCommunity}>Open community</button>
              )}
            </>
          ) : oauthReturnPath ? (
            <>
              <a className="cl-primary" href={oauthReturnPath} onClick={clearStoredOAuthReturn}>
                Continue sign-in{returnApp ? ` to ${returnApp.name}` : ""}
              </a>
              <button type="button" className="cl-secondary" onClick={openCommunity}>Open community</button>
            </>
          ) : returnApp ? (
            <>
              <a className="cl-primary" href={returnApp.url}>Return to {returnApp.name}</a>
              <button type="button" className="cl-secondary" onClick={openCommunity}>Open community</button>
            </>
          ) : (
            <button type="button" className="cl-primary" onClick={openCommunity}>Open community</button>
          )}
        </Card>
      );
    }
    if (viewer?.state === "blocked") return <Card title={`You can't join ${name}`} note={null} />;
    if (!d.available) return <Card title={`Join ${name}`} note={`${name} isn't taking new members right now.`} />;
    if (viewer?.setup_required) {
      const onboardingHref = buildOnboardingUrlForCommunityReturn({
        community: slug,
        plan: requestedPlan,
        period: requestedPeriod,
        app: requestedAppId,
      });
      return <Card title={`Join ${name}`} note={`Finish setting up your Polynet account to join ${name}.`}><a className="cl-primary" href={onboardingHref}>Finish setup</a></Card>;
    }
    if (viewer?.state === "pending") {
      return (
        <Card title={<><span className="cl-dot is-wait" aria-hidden="true" />Request sent</>} note="You're waiting for the host to let you in. We'll email you when they do.">
          <button type="button" className="cl-secondary" disabled={phase.kind === "busy"} onClick={() => void cancelRequest()}>{phase.kind === "busy" ? "Cancelling…" : "Cancel request"}</button>
          {errorLine}
        </Card>
      );
    }
    if (viewer?.state === "denied" && !viewer.can_request_again) {
      const until = viewer.reapply_at ? new Date(viewer.reapply_at).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : null;
      return <Card title="Not this time" note={until ? `The host declined your request. You can ask again on ${until}.` : "The host declined your request."} />;
    }

    if (d.gate === "checkout") {
      if (d.plans.length === 0) return <Card title={`Join ${name}`} note={`${name} isn't taking payments right now. Check back soon.`} />;
      const chosen = d.plans[planIndex] ?? d.plans[0];
      return (
        <Card title={`Join ${name}`} note={null}>
          {d.plans.length > 1 ? (
            <fieldset className="cl-plans">
              <legend>Choose a plan</legend>
              {d.plans.map((plan, index) => (
                <label key={`${plan.plan ?? "base"}:${plan.billing_period}`} className={index === planIndex ? "is-on" : ""}>
                  <input type="radio" name="cl-plan" checked={index === planIndex} onChange={() => setPlanIndex(index)} />
                  <span className="cl-plan-name">{plan.title}{plan.billing_period === "annual" ? " · yearly" : ""}</span>
                  <span className="cl-plan-price">{planPrice(plan)}</span>
                </label>
              ))}
            </fieldset>
          ) : (
            <div className="cl-price">{chosen.price}<span>/{chosen.billing_period === "annual" ? "year" : "month"}</span></div>
          )}
          <button type="button" className="cl-primary" disabled={phase.kind === "busy" || props.sessionCheckPending} onClick={() => void checkout(chosen)}>
            {phase.kind === "busy" ? "Opening checkout…" : props.sessionCheckPending ? "Checking…" : `Join for ${planPrice(chosen)}`}
          </button>
          <p className="cl-fine">You pay with Stripe{d.signed_in ? "" : ", then sign in with the same email"}. Cancel anytime.</p>
          {errorLine}
          {footer}
          {signInLine}
        </Card>
      );
    }
    // Direct paid plan link on a free/open community: open straight into that
    // paid tier's checkout while keeping a one-click option to join free instead.
    // Never shown to removed/denied members who require manager reapproval.
    if (d.gate === "join" && requestedTierPlan && viewer?.state !== "denied") {
      return (
        <Card title={`Join ${name} · ${requestedTierPlan.title}`} note={null}>
          <div className="cl-price">{requestedTierPlan.price}<span>/{requestedTierPlan.billing_period === "annual" ? "year" : "month"}</span></div>
          <button type="button" className="cl-primary" disabled={phase.kind === "busy" || props.sessionCheckPending} onClick={() => void checkout(requestedTierPlan)}>
            {phase.kind === "busy" ? "Opening checkout…" : props.sessionCheckPending ? "Checking…" : `Join for ${planPrice(requestedTierPlan)}`}
          </button>
          <button type="button" className="cl-secondary" disabled={phase.kind === "busy" || props.sessionCheckPending} onClick={() => void join()}>
            Or join the community free
          </button>
          <p className="cl-fine">You pay with Stripe{d.signed_in ? "" : ", then sign in with the same email"}. Cancel anytime.</p>
          {errorLine}
          {footer}
          {signInLine}
        </Card>
      );
    }
    const asks = d.gate === "request_access";
    // Signing in is how a visitor joins, so the buttons say how. They come back
    // to intent=join, which finishes it without another tap. Shown while their
    // session is still being checked, unless they're on their way back.
    const visiting = !d.signed_in && !props.session && !(props.sessionCheckPending && intent === "join");
    return (
      <Card title={`Join ${name}`} note={asks ? "The host reviews each request. You'll hear back by email." : `Free to join.${c.member_count > 1 ? ` ${c.member_count.toLocaleString()} members.` : ""}`}>
        {visiting ? (
          <SignInChoices returnTo={joinReturn} />
        ) : (
          <button type="button" className="cl-primary" disabled={phase.kind === "busy" || props.sessionCheckPending} onClick={() => void join()}>
            {phase.kind === "busy" ? (asks ? "Sending…" : "Joining…") : props.sessionCheckPending ? "Checking…" : asks ? (viewer?.state === "denied" ? "Ask again" : "Ask to join") : "Join"}
          </button>
        )}
        {errorLine}
        {footer}
        {signInLine}
      </Card>
    );
  }

  const steps = data!.gate === "checkout"
    ? ["Choose a plan and pay with Stripe.", "Sign in with the email you paid with.", "You're in. Cancel anytime from Settings."]
    : data!.gate === "request_access"
      ? ["Sign in with email or Google.", "Ask to join. The host reviews it.", "You're in once they say yes."]
      : ["Sign in with email or Google.", "Join.", "You're in."];
  const hasInside = c.courses.length > 0 || data!.events.length > 0 || Boolean(data!.guide) || Boolean(data!.app);
  const paidPlans = data!.gate === "checkout" ? data!.plans.filter((plan) => plan.billing_period !== "annual") : [];
  const aboutLong = (c.about ?? "").length > 600;

  return (
    <div className="cl-page">
      <header className="cl-top">
        <a href="/" className="cl-brand">Polynet</a>
        {!data!.signed_in ? <a href={loginHref(hereNow)} className="cl-top-signin">Sign in</a> : null}
      </header>

      <section className="cl-cover">
        {c.banner_url ? (
          <StableFramedMedia
            className="cl-banner"
            imageUrl={c.banner_url}
            frame={{ focusX: c.banner_focus_x, focusY: c.banner_focus_y, zoom: c.banner_zoom }}
            alt=""
            aria-hidden
          />
        ) : (
          <div className="cl-banner is-plain" aria-hidden="true" />
        )}
        <CommunityAvatar
          communityId={c.id}
          name={c.name}
          imageUrl={c.avatar_url}
          focusX={c.avatar_focus_x}
          focusY={c.avatar_focus_y}
          zoom={c.avatar_zoom}
          className="cl-logo"
          fallbackClassName="cl-logo-fallback"
          alt=""
          aria-hidden
        />
      </section>

      <main className="cl-main">
          <div className="cl-head">
            <h1>{c.name}</h1>
            {c.one_liner ? <p className="cl-oneliner">{c.one_liner}</p> : null}
            <div className="cl-facts">
              {data!.host ? (
                <span className="cl-fact">
                  <UserAvatar
                    className="cl-face"
                    name={data!.host.name}
                    imageUrl={data!.host.avatar_url}
                    focusX={data!.host.avatar_focus_x}
                    focusY={data!.host.avatar_focus_y}
                    zoom={data!.host.avatar_zoom}
                    alt=""
                    aria-hidden
                  />
                  Hosted by {data!.host.name}
                </span>
              ) : null}
              <span className="cl-fact">{c.member_count > 1 ? `${c.member_count.toLocaleString()} members` : "Just started"}</span>
              {data!.guide ? <span className="cl-fact is-guide">Has a guide</span> : null}
            </div>
          </div>

          <aside className="cl-card-slot" aria-label="Join">{joinCard}</aside>

        <div className="cl-body">
          {showOwnerNote ? (
            <div className="cl-owner-note">
              <strong>Only you see this</strong>
              <p>Your page fills in as your community grows. Add a one-liner, an about and a banner in Settings; courses, events and your guide show up here on their own.</p>
              <a href={`/c/${slug}/settings`}>Open Settings</a>
            </div>
          ) : null}

          {c.about ? (
            <section className="cl-section">
              <h2>About</h2>
              <p className={`cl-about${aboutLong && !aboutOpen ? " is-clipped" : ""}`}>{c.about}</p>
              {aboutLong ? <button type="button" className="cl-link" onClick={() => setAboutOpen((open) => !open)}>{aboutOpen ? "Show less" : "Read more"}</button> : null}
            </section>
          ) : null}

          {hasInside ? (
            <section className="cl-section">
              <h2>What's inside</h2>
              <div className="cl-tiles">
                {c.courses.length ? (
                  <div className="cl-tile">
                    <div className="cl-tile-label">Courses</div>
                    {c.courses.map((course) => (
                      <div key={course.title} className="cl-row"><span>{course.title}</span><span className="cl-dim">{course.lessons} {course.lessons === 1 ? "lesson" : "lessons"}</span></div>
                    ))}
                  </div>
                ) : null}
                {data!.events.length ? (
                  <div className="cl-tile">
                    <div className="cl-tile-label">Coming up</div>
                    {data!.events.map((event) => {
                      const when = eventDay(event.starts_at);
                      return (
                        <div key={`${event.title}:${event.starts_at}`} className="cl-event">
                          <span className="cl-date"><span>{when.weekday}</span><b>{when.day}</b></span>
                          <span>{event.title}<span className="cl-sub">{[when.time, event.place, event.repeats ? `repeats ${event.repeats}` : null].filter(Boolean).join(" · ")}</span></span>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                {data!.guide ? (
                  <div className="cl-tile is-guide">
                    <div className="cl-tile-label">The guide</div>
                    <p>Members can ask the community's guide anything it knows, from its courses and what the host has taught it.</p>
                  </div>
                ) : null}
                {data!.app ? (
                  <a className="cl-tile is-app" href={buildPolynetOutboundAppUrl(data!.app.url, slug)} target="_blank" rel="noreferrer">
                    <span className="cl-app-mark" aria-hidden="true">{initials(data!.app.name)}</span>
                    <span className="cl-app-text"><span>{data!.app.name} <span className="cl-dim">· the community's app</span></span><span className="cl-dim">Members sign in with the same verified email.</span></span>
                    <span className="cl-dim">{data!.app.host}</span>
                  </a>
                ) : null}
              </div>
            </section>
          ) : null}

          {data!.host ? (
            <section className="cl-section">
              <h2>Your host</h2>
              <div className="cl-host">
                <UserAvatar
                  className="cl-face is-big"
                  name={data!.host.name}
                  imageUrl={data!.host.avatar_url}
                  focusX={data!.host.avatar_focus_x}
                  focusY={data!.host.avatar_focus_y}
                  zoom={data!.host.avatar_zoom}
                  alt=""
                  aria-hidden
                />
                <div><div className="cl-host-name">{data!.host.name}</div>{data!.host.bio ? <p>{data!.host.bio}</p> : null}</div>
              </div>
            </section>
          ) : null}

          {paidPlans.length > 1 ? (
            <section className="cl-section">
              <h2>Plans</h2>
              <div className="cl-plan-cards">
                {paidPlans.map((plan) => (
                  <div key={plan.plan ?? "base"} className="cl-plan-card">
                    <div className="cl-plan-title">{plan.title}</div>
                    <div className="cl-price">{plan.price}<span>/month</span></div>
                    {plan.includes.length ? <div className="cl-dim">Includes {plan.includes.join(", ")}</div> : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {!returnSessionId && data!.available && viewer?.state !== "member" ? (
            <section className="cl-section">
              <h2>How joining works</h2>
              <ol className="cl-steps">{steps.map((step, index) => <li key={step}><span>{index + 1}</span>{step}</li>)}</ol>
            </section>
          ) : null}
        </div>
      </main>

      <footer className="cl-foot">
        <span>A community on Polynet</span>
        <span>{data!.terms_url ? <a href={data!.terms_url}>Terms</a> : null}{data!.privacy_url ? <a href={data!.privacy_url}>Privacy</a> : null}</span>
      </footer>
    </div>
  );
}

function Card(props: { title: React.ReactNode; note: string | null; children?: React.ReactNode }) {
  return (
    <div className="cl-card">
      <div className="cl-card-title">{props.title}</div>
      {props.note ? <p className="cl-card-note">{props.note}</p> : null}
      {props.children}
    </div>
  );
}
