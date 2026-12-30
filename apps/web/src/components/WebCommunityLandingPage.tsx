import { buildCommunityTabPath } from "../../../../shared/webAppRouteState";
import { communityCheckoutReturnId } from "../../../../shared/publicEntryRoute";
import { visitorJoinLabel } from "../../../../shared/communityFunnelUi";
import { isValidCommunitySlug } from "../../../../shared/communitySlug";
import { canceledPlanReturn, isPlanJoin, pendingAuthorization, planAuthorizationPath, rememberAuthorization } from "../../../../shared/publicPlanJoin";
import { MEMBER_BILLING_PATH } from "../../../../shared/memberBilling";
// A community's landing page, /c/<slug> (Neil, Nov 13; mock: "Community
// landing page"). It replaces sending visitors to the community's site: the
// page sells the community and lets people in, right here in the app. Every
// section comes from what the community already has, and an empty one is left
// out. The join card is the only thing that acts: Join (open), Ask to join
// (approval), or a plan, paid cash first (Stripe, then one sign-in).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { APP_ADMISSION_TIMEOUT_MS, withAsyncDeadline } from "../../../../shared/asyncDeadline";
import { resolveAuthSubject, type AuthSessionLike } from "../../../../shared/authSession";
import type { CommunityAccess } from "../../../../shared/communityTypes";
import { useLiveQuery } from "../../../../shared/liveQuery";
import { ConnectedMemberEntry, PurchaseRecovery } from "./ConnectedMemberEntry";
import { CommunityAvatar } from "../../../../shared/CommunityAvatar";
import { OfferGallery, offerSlides } from "./CommunityOfferMedia";
import { CommunityOfferMap } from "./CommunityOfferMap";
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
} from "../../../../shared/webAppRouteState";
import {
  buildPolynetOutboundAppUrl,
  captureDistributionAttributionFromLocation,
} from "../../../../shared/distributionAttribution";
import { APP_THEME_STORAGE_KEY, parseAppTheme } from "../../../../shared/theme";
import { Icon, KitApp } from "../v1/kit";
import { CourseCatalog, MembershipHighlights, MobileOfferFacts, OfferQuestions, publicAbout } from "./CommunityOfferContent";
import "./WebCommunityLandingPage.css";
import "./CommunityOffer.css";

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
  | { kind: "checkout_refunded" }
  | { kind: "checkout_inactive" }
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
  const subject = resolveAuthSubject(props.session as AuthSessionLike);
  return <CommunityOffer key={JSON.stringify([props.communitySlug, subject])} {...props} subject={subject} />;
}

function CommunityOffer(props: Props & { subject: string | null }) {
  const slug = props.communitySlug.toLowerCase();
  const [page, setPage] = useState<CommunityLandingPage | null | "missing" | "unreachable">(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const [chosenPlan, setChosenPlan] = useState<CommunityLandingPlan | null>(null);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [light, setLight] = useState(() =>
    (parseAppTheme(readStored("polynet.public-theme")) ?? parseAppTheme(readStored(APP_THEME_STORAGE_KEY)) ?? "light") === "light"
  );
  // Bumped by "Check again" to re-run the finish after a slow confirmation.
  const [finishAttempt, setFinishAttempt] = useState(0);
  const autoActed = useRef(false);

  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const initialCheckoutParam = params.get("checkout");
  const [returnSessionId, setReturnSessionId] = useState(() => communityCheckoutReturnId(initialCheckoutParam));
  const intent = params.get("intent");
  const requestedPlan = params.get("plan");
  const requestedPeriod = params.get("period");
  const appParam = params.get("app")?.trim() ?? "";
  const requestedAppId = params.getAll("app").length === 1 && /^app_[a-f0-9]{20}$/.test(appParam) ? appParam : null;
  const postJoinTimerRef = useRef<number | null>(null);

  const [incomingHash] = useState(() => isPlanJoin(window.location.hash) ? window.location.hash : null);
  const [storageFailed, setStorageFailed] = useState(false);
  const callbacks = typeof page === "object" ? page?.public_redirect_urls : undefined;
  const oauthReturnPath = useMemo(() => incomingHash
    ? planAuthorizationPath(incomingHash, requestedAppId, callbacks)
    : pendingAuthorization(requestedAppId, slug, callbacks), [incomingHash, requestedAppId, slug, callbacks]);
  useEffect(() => {
    if (!incomingHash || !requestedAppId || !oauthReturnPath) return;
    if (!rememberAuthorization(requestedAppId, slug, oauthReturnPath, true)) {
      setStorageFailed(true);
      return;
    }
    if (window.location.hash === incomingHash) {
      try {
        window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      } catch {
        // Restricted browsers can block history changes. The public fragment
        // contains no verifier or private return state.
      }
    }
  }, [incomingHash, requestedAppId, oauthReturnPath, slug]);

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

  const latestRead = useRef(0);
  const [requestCheck, setRequestCheck] = useState<"idle" | "checking" | "pending">("idle");
  const load = useCallback(async (reason: "offer" | "request" = "offer") => {
    const read = ++latestRead.current;
    setRequestCheck(reason === "request" ? "checking" : "idle");
    if (reason === "request") setError(null);
    try {
      const next = await withAsyncDeadline(fetchCommunityLanding(props.session, slug, { appId: requestedAppId }), {
        timeoutMs: APP_ADMISSION_TIMEOUT_MS, code: "community_landing_timeout",
      });
      if (read !== latestRead.current) return null;
      // The edge may have timed out and served the plain app shell.
      const current = next?.community.slug;
      if (current && current !== slug && isValidCommunitySlug(current) &&
          window.location.pathname.toLowerCase().replace(/\/$/, "") === "/c/" + slug) {
        window.location.replace("/c/" + current + window.location.search + window.location.hash);
        return null;
      }
      setPage(next ?? "missing");
      const stillWaiting = next?.viewer?.state === "pending" || (next?.paid_joins_closed && next.viewer?.state === "visitor");
      setRequestCheck(reason === "request" && stillWaiting ? "pending" : "idle");
      return next;
    } catch {
      if (read !== latestRead.current) return null;
      setRequestCheck("idle");
      if (reason === "request") setError("Couldn’t check access. Try again.");
      setPage((current) => (current && typeof current === "object" ? current : "unreachable"));
      return null;
    }
  }, [props.session, slug, requestedAppId]);

  useEffect(() => {
    captureDistributionAttributionFromLocation(slug);
  }, [slug]);

  useEffect(() => {
    void load();
    return () => { latestRead.current++; };
  }, [load]);

  const data = page && typeof page === "object" ? page : null;

  // A payment report may arrive after sign-in. A live signal only triggers
  // a fresh offer read, never admission or a purchase.
  const waitingForSeller = Boolean(data?.paid_joins_closed && data.gate === "checkout" &&
    data.viewer?.state === "visitor" && !data.viewer.setup_required && !data.viewer.has_paid_subscription);
  const waiting = (data?.viewer?.state === "pending" || waitingForSeller) && data?.signed_in &&
    !props.sessionCheckPending && !returnSessionId;
  const access = useLiveQuery<CommunityAccess | null>(props.session, "communityAccessQueries:getMyCommunityAccessBySlug",
    waiting && props.subject ? { authSubject: props.subject, communitySlug: slug } : null);
  useEffect(() => {
    if (!waiting || phase.kind !== "idle" || access.data === undefined) return;
    if (waitingForSeller ? access.data?.can_enter_community :
        access.data?.join_request_status !== "pending" || access.data.entry_policy === "paid_subscription") {
      void load("request");
    }
  }, [waiting, waitingForSeller, access.data, phase.kind, load]);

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
  const showMemberStart = data?.app_checkout && !oauthReturnPath;
  const openCommunity = useCallback(() => {
    clearPostJoinTimer();
    clearStoredOAuthReturn();
    window.location.assign(buildCommunityTabPath(slug, "agent") ?? "/discover");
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
      if (showMemberStart) return;
      const delayMs = oauthReturnPath || returnApp?.url ? 1800 : defaultDelayMs;
      postJoinTimerRef.current = window.setTimeout(() => {
        postJoinTimerRef.current = null;
        openAfterJoin();
      }, delayMs);
    },
    [clearPostJoinTimer, oauthReturnPath, openAfterJoin, returnApp?.url, showMemberStart],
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
          if (showMemberStart) void load();
          scheduleOpenAfterJoin(900);
          return;
        }
        if (result.status === "pending") {
          if (attempt < 30) { window.setTimeout(() => { if (!cancelled) void tryFinish(attempt + 1); }, 2000); return; }
          setPhase({ kind: "still_confirming" });
          return;
        }
        if (result.status === "refunded") {
          writeStored(CHECKOUT_SECRET_KEY(returnSessionId), null);
          setPhase({ kind: "checkout_refunded" });
        } else if (result.status === "inactive") {
          setPhase({ kind: "checkout_inactive" });
        } else {
          setPhase({ kind: result.status === "expired" ? "checkout_expired" : "checkout_unmatched" });
        }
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
  }, [returnSessionId, Boolean(data), props.session, props.sessionCheckPending, slug, scheduleOpenAfterJoin, clearPostJoinTimer, finishAttempt, showMemberStart, load]);

  const join = useCallback(async () => {
    if (!data || props.sessionCheckPending) return;
    if (!props.session) {
      window.location.assign(loginHref(joinReturnPath(slug)));
      return;
    }
    setPhase({ kind: "busy" }); setError(null);
    try {
      const result = await joinCommunityFromLanding(props.session, slug);
      if (result.outcome === "approval_pending" && data.viewer) {
        latestRead.current++;
        setRequestCheck("idle");
        setPage({ ...data, viewer: { ...data.viewer, state: "pending" } });
        setPhase({ kind: "idle" });
        return;
      }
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
    try { await cancelCommunityJoinRequestFromLanding(props.session, slug); await load("request"); }
    catch (cancelError) { setError(joinErrorText(cancelError, data?.community.name ?? "")); }
    setPhase({ kind: "idle" });
  }, [props.session, slug, load, data?.community.name]);

  const checkout = useCallback(async (plan: CommunityLandingPlan) => {
    if (!data || props.sessionCheckPending || phase.kind === "busy" || data.paid_joins_closed) return;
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
  }, [data, phase.kind, props.session, props.sessionCheckPending, slug, requestedAppId]);

  // Consume the sign-in intent once, even if a request is already pending.
  // Otherwise withdrawing it changes the viewer to a visitor and submits again.
  useEffect(() => {
    if (incomingHash || initialCheckoutParam || autoActed.current || intent !== "join" || props.sessionCheckPending ||
      !props.session || !data?.signed_in || !data.viewer || data.viewer.setup_required) return;
    autoActed.current = true;
    const clean = new URL(window.location.href);
    clean.searchParams.delete("intent");
    window.history.replaceState(window.history.state, "", clean);
    if (data.viewer.state !== "visitor" || data.viewer.can_rejoin_on_app || data.viewer.has_paid_subscription || !data.available) return;
    if (data.gate !== "join" && data.gate !== "request_access") return;
    void join();
  }, [incomingHash, initialCheckoutParam, intent, data, props.session, props.sessionCheckPending, join]);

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
  const canceledReturn = initialCheckoutParam === "canceled" && !storageFailed
    ? canceledPlanReturn(oauthReturnPath, requestedAppId, callbacks) ??
      (returnApp?.app_id === requestedAppId ? returnApp.url : null)
    : null;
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
      if (showMemberStart) return <MemberStart page={d} />;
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
    if (phase.kind === "finishing" || (returnSessionId && phase.kind === "idle")) return <Card title={<><span className="cl-spin" aria-hidden="true" />Checking your payment…</>} note="This usually takes a few seconds." />;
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
    if (phase.kind === "checkout_refunded") {
      return (
        <Card title="Payment refunded" note="This payment was refunded before your membership started. You don’t need to pay again.">
          <a className="cl-primary" href="mailto:support@polynet.ai">Contact support</a>
        </Card>
      );
    }
    if (phase.kind === "checkout_inactive") {
      return (
        <Card title="This checkout doesn’t give you access" note="Don’t pay again. Check Billing for any ongoing subscription or contact support with your receipt.">
          <a className="cl-primary" href={MEMBER_BILLING_PATH}>Open Billing</a>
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
    if (incomingHash && (!oauthReturnPath || storageFailed)) {
      return <Card title="Couldn’t connect to the site" note={storageFailed
        ? "Allow session storage and try again in the same tab."
        : "Return to the site and start again. Its sign-in settings may have changed."} />;
    }
    const key = (requestedPlan ?? "member").trim().toLowerCase();
    const period = requestedPeriod?.trim().toLowerCase();
    const requestedOffer = params.getAll("plan").length <= 1 && params.getAll("period").length <= 1
      ? d.plans.find(plan => (plan.plan ?? "member") === key &&
          (period === undefined || period === plan.billing_period)) : null;
    const requestedTierPlan = requestedOffer?.plan ? requestedOffer : null;

    if (viewer?.state === "member") {
      if (showMemberStart && d.member_start) return <MemberStart page={d} />;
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
        !oauthReturnPath && !d.paid_joins_closed && !d.app_checkout && requestedPlan && !d.is_owner && (d.gate === "checkout" || viewer.has_paid_subscription),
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
              {returnApp ? (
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
              {viewer.has_paid_subscription && requestedOffer && !d.paid_joins_closed && !d.app_checkout && !d.is_owner && (
                <a className="cl-secondary" href={`/c/${encodeURIComponent(slug)}/settings`}>Manage plan in Settings</a>
              )}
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
    if (viewer?.has_paid_subscription) {
      return (
        <Card title="Check your membership" note="You already have a subscription here. It may still renew even if paid access ended. Review it in Billing before paying again.">
          <a className="cl-primary" href={MEMBER_BILLING_PATH}>Open Billing</a>
        </Card>
      );
    }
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
      const disabled = phase.kind === "busy" || requestCheck === "checking" || props.sessionCheckPending;
      return (
        <Card title={<><span className="cl-dot is-wait" aria-hidden="true" />{requestCheck === "pending" ? "Still waiting for approval" : "Request sent"}</>} note="The host reviews each request. We’ll email you when you’re in.">
          <button type="button" className="cl-primary" disabled={disabled} onClick={() => void load("request")}>{requestCheck === "checking" ? "Checking…" : "Check status"}</button>
          <button type="button" className="cl-secondary" disabled={disabled} onClick={() => void cancelRequest()}>{phase.kind === "busy" ? "Cancelling…" : "Cancel request"}</button>
          {errorLine}
        </Card>
      );
    }
    if (viewer?.state === "denied" && !viewer.can_request_again) {
      const until = viewer.reapply_at ? new Date(viewer.reapply_at).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : null;
      return <Card title="Not this time" note={until ? `The host declined your request. You can ask again on ${until}.` : "The host declined your request."} />;
    }

    if (viewer?.state === "visitor" && viewer.can_rejoin_on_app) {
      return (
        <Card title="Welcome back" note="Your purchase still gives you access. You can return without paying again.">
          <button type="button" className="cl-primary" disabled={phase.kind === "busy" || props.sessionCheckPending} onClick={() => void join()}>
            {phase.kind === "busy" ? "Returning…" : "Return to community"}
          </button>
          {errorLine}
          {footer}
        </Card>
      );
    }
    // A saved landing link must never silently select a different price.
    if ((requestedPlan !== null || requestedPeriod !== null) && !requestedOffer &&
        !d.app_checkout && !d.paid_joins_closed && (d.gate === "checkout" || d.gate === "join")) {
      const current = new URLSearchParams(params);
      current.delete("plan");
      current.delete("period");
      return <Card title="That offer is no longer available" note="Check the current membership options before continuing.">
        <a className="cl-secondary" href={"/c/" + encodeURIComponent(slug) + "?" + current}>See current options</a>
        {signInLine}
      </Card>;
    }
    if (d.gate === "checkout") {
      if (d.paid_joins_closed && d.signed_in) return (
        <Card
          title={requestCheck === "checking" ? "Checking membership…" : requestCheck === "pending" ? "Still waiting for access" : "Check your membership"}
          note={requestCheck === "pending"
            ? "If your access doesn’t arrive, contact the seller with your receipt. Don’t pay again."
            : "We haven’t found access for this account yet. If you just paid, give the seller time to confirm it. Use the email you paid with. Don’t pay again."}
        >
          <PurchaseRecovery checking={requestCheck === "checking" || props.sessionCheckPending} retry={() => void load("request")} />
          {errorLine}
        </Card>
      );
      if (d.paid_joins_closed) return (
        <Card title="Already purchased?" note="Sign in with the email you used to pay. The host handles purchases and billing outside Polynet.">
          {signInLine}
        </Card>
      );
      if (d.app_checkout && !d.signed_in) return (
        <Card title="Confirm your membership offer" note="Sign in with the email you used to start your purchase.">
          <a href={loginHref(hereNow)} className="cl-primary">Sign in to continue</a>
        </Card>
      );
      if (d.app_checkout && !d.plans.length) return (
        <Card title="Check your purchase" note="If you opened Stripe, finish there. Otherwise, return to the offer with the same email to check your access." />
      );
      if (d.plans.length === 0) return (
        <Card title="Paid joining paused" note="New memberships are unavailable right now. Existing members can still sign in.">
          {signInLine}
        </Card>
      );
      // Select from the current offers during render, including the first
      // render after discovery. A stored array index could point at a new tier.
      const planIndex = selectInitialLandingPlanIndex(d.plans,
        chosenPlan ? chosenPlan.plan ?? "member" : requestedPlan, chosenPlan?.billing_period ?? requestedPeriod);
      const chosen = d.plans[planIndex];
      return (
        <Card compact={!d.signed_in && d.plans.length === 1} title={d.app_checkout ? chosen.title : "Paid membership"} note={null}>
          {!d.signed_in && d.plans.length === 1 && <MobileOfferFacts page={d} label={planPrice(chosen)} />}
          {d.plans.length > 1 ? (
            <fieldset className="cl-plans">
              <legend>Choose a plan</legend>
              {d.plans.map((plan, index) => (
                <label key={`${plan.plan ?? "base"}:${plan.billing_period}`} className={index === planIndex ? "is-on" : ""}>
                  <input type="radio" name="cl-plan" checked={index === planIndex} onChange={() => setChosenPlan(plan)} />
                  <span className="cl-plan-name">{plan.title}{plan.billing_period === "annual" ? " · yearly" : ""}</span>
                  <span className="cl-plan-price">{planPrice(plan)}</span>
                </label>
              ))}
            </fieldset>
          ) : (
            <div className="cl-price">{chosen.price}<span>/{chosen.billing_period === "annual" ? "year" : "month"}</span></div>
          )}
          <MembershipHighlights page={d} plan={chosen} />
          <button type="button" className="cl-primary" disabled={phase.kind === "busy" || props.sessionCheckPending} onClick={() => void checkout(chosen)}>
            {phase.kind === "busy" ? "Opening checkout…" : props.sessionCheckPending ? "Checking…" : d.resume_checkout ? "Resume checkout" : visitorJoinLabel(chosen)}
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
            {phase.kind === "busy" ? "Opening checkout…" : props.sessionCheckPending ? "Checking…" : visitorJoinLabel(requestedTierPlan)}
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
    const action = asks && viewer?.state === "denied" ? "Ask again" : visitorJoinLabel(asks ? "request_access" : "join");
    const visiting = !d.signed_in && !props.session && !(props.sessionCheckPending && intent === "join");
    return (
      <Card compact={visiting} title={asks ? "By request" : "Free membership"} note={asks ? "The host reviews each request. You'll hear back by email." : "No payment required."}>
        {visiting && <MobileOfferFacts page={d} label={asks ? "By request" : "Free membership"} />}
        <MembershipHighlights page={d} />
        {visiting ? (
          <a className="cl-primary" href={loginHref(joinReturn)}>{action}<Icon name="arrow" /></a>
        ) : (
          <button type="button" className="cl-primary" disabled={phase.kind === "busy" || props.sessionCheckPending} onClick={() => void join()}>
            {phase.kind === "busy" ? (asks ? "Sending…" : "Joining…") : props.sessionCheckPending ? "Checking…" : action}
            <Icon name="arrow" />
          </button>
        )}
        {errorLine}
        {footer}
        {signInLine}
      </Card>
    );
  }

  const slides = offerSlides(c, data!.app?.host);
  const about = publicAbout(data!);
  const intro = about.split(/\n\s*\n/)[0];
  const aboutLong = intro !== about || about.length > 480;
  const paidPlans = data!.gate === "checkout" ? data!.plans.filter((plan) => plan.billing_period !== "annual") : [];

  return (
    <KitApp view="home" part="flow" light={light} className="offer-frame">
      <div className="cl-page cl-offer" data-light={light || undefined}>
        <header className="offer-top">
          <div className="offer-name">
            <CommunityAvatar
              communityId={c.id}
              name={c.name}
              imageUrl={c.avatar_url}
              focusX={c.avatar_focus_x}
              focusY={c.avatar_focus_y}
              zoom={c.avatar_zoom}
              className="offer-logo"
              fallbackClassName="offer-initials"
              alt=""
              aria-hidden
            />
            <strong>{c.name}</strong>
          </div>
          <button type="button" className="offer-theme" onClick={() => {
            writeStored("polynet.public-theme", light ? "dark" : "light");
            setLight(!light);
          }}>{light ? "Dark" : "Light"} mode</button>
          {!data!.signed_in ? <a href={loginHref(hereNow)} className="cl-top-signin">Sign in</a> : null}
        </header>
        {slides.length > 0 && <OfferGallery key={slug} slides={slides} />}
        <main className={slides.length ? "offer-grid with-banner" : "offer-grid"}>
          <div className="offer-head">
            <h1>{c.name}</h1>
            {c.one_liner ? <p className="offer-tag">{c.one_liner}</p> : null}
            {data!.host || c.member_count > 1 ? (
              <div className="offer-facts">
                {data!.host ? <>
                  <UserAvatar className="cl-face" name={data!.host.name} imageUrl={data!.host.avatar_url}
                    focusX={data!.host.avatar_focus_x} focusY={data!.host.avatar_focus_y} zoom={data!.host.avatar_zoom}
                    alt="" aria-hidden />
                  {data!.host.bio ? (
                    <details>
                      <summary>Hosted by <strong>{data!.host.name}</strong></summary>
                      <p>{data!.host.bio}</p>
                    </details>
                  ) : <span>Hosted by <strong>{data!.host.name}</strong></span>}
                </> : null}
                {c.member_count > 1 ? <span>{data!.host ? "·  " : ""}{c.member_count.toLocaleString()} members</span> : null}
              </div>
            ) : null}
          </div>
          <aside className="offer-membership" aria-label="Membership" id="membership">
            <CommunityOfferMap key={slug} page={data!} />
            {canceledReturn && (
              <a className="cl-secondary" href={canceledReturn} referrerPolicy="no-referrer" onClick={clearStoredOAuthReturn}>
                Back to {new URL(canceledReturn).host}
              </a>
            )}
            {joinCard}
          </aside>
          <div className="offer-about">
            {showOwnerNote ? (
              <div className="cl-owner-note">
                <strong>Only you see this</strong>
                <p>Your page fills in as your community grows. Add a one-liner, an about and a banner in Settings; courses, events and your guide show up here on their own.</p>
                <a href={`/c/${slug}/settings`}>Open Settings</a>
              </div>
            ) : null}

            {about ? (
              <section className="cl-section">
                <h2>About the community</h2>
                <p className="cl-about">{aboutOpen ? about : intro.length > 480 ? intro.slice(0, 477).trimEnd() + "…" : intro}</p>
                {aboutLong ? <button type="button" className="cl-link" aria-expanded={aboutOpen} onClick={() => setAboutOpen((open) => !open)}>{aboutOpen ? "Show less ↑" : "Read more ↓"}</button> : null}
              </section>
            ) : null}
          </div>
          <div className="offer-wide">
            <CourseCatalog courses={c.courses} />
            {data!.events.length || data!.app ? (
              <div className="cl-tiles">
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
                {data!.app ? (
                  <a className="cl-tile is-app" href={buildPolynetOutboundAppUrl(data!.app.url, slug)} target="_blank" rel="noreferrer">
                    <span className="cl-app-mark" aria-hidden="true">{initials(data!.app.name)}</span>
                    <span className="cl-app-text"><span>{data!.app.name} <span className="cl-dim">· the community's app</span></span><span className="cl-dim">Members sign in with the same verified email.</span></span>
                    <span className="cl-dim">{data!.app.host}</span>
                  </a>
                ) : null}
              </div>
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

            {!data!.signed_in && !props.session && !initialCheckoutParam && phase.kind === "idle" && <>
              <OfferQuestions page={data!} key={slug} />
              {data!.available && (data!.gate !== "checkout" || data!.plans.length > 0) && <div className="offer-end">
                <strong>{c.name}</strong>
                {data!.gate === "join" && !requestedPlan ? <a className="cl-primary" href={loginHref(joinReturn)}>Join community <Icon name="arrow" /></a> :
                  <button type="button" className="cl-secondary" onClick={() => {
                    const card = document.querySelector<HTMLElement>("#membership .cl-card");
                    card?.scrollIntoView({ block: "center" });
                    card?.querySelector<HTMLElement>("input:checked, .cl-primary, a")?.focus({ preventScroll: true });
                  }}>View membership</button>}
              </div>}
            </>}
          </div>
        </main>
        <footer className="cl-foot">
          <span>Powered by <a href="/">Polynet</a></span>
          <span>{data!.terms_url ? <a href={data!.terms_url}>Terms</a> : null}{data!.privacy_url ? <a href={data!.privacy_url}>Privacy</a> : null}</span>
        </footer>
      </div>
    </KitApp>
  );
}

export function MemberStart({ page }: { page: Pick<CommunityLandingPage, "community" | "return_app" | "member_start"> }) {
  const { slug, courses } = page.community;
  const start = page.member_start;
  const first = courses.find(course => course.module_id);
  const home = buildCommunityTabPath(slug, "agent") ?? "/discover";
  return (
    <Card title={start ? `Welcome to ${start.plan}` : "You're in"} note="Your membership is active. You can come back here anytime.">
      {page.return_app && <a className="cl-primary" href={page.return_app.url}>Open {page.return_app.name}</a>}
      <a className="cl-secondary" href={buildCommunityTabPath(slug, "resources", first?.module_id) ?? home}>
        {first ? `Start “${first.title}”` : "Browse lessons"}
      </a>
      <a className="cl-secondary" href={buildCommunityTabPath(slug, "pods", null, null, null, start?.pod_slug) ?? home}>Open your group</a>
      <a className="cl-secondary" href={buildCommunityTabPath(slug, "events") ?? home}>See upcoming sessions</a>
      <a className="cl-link" href={home}>Community home</a>
      <a className="cl-link" href={MEMBER_BILLING_PATH}>Manage billing</a>
    </Card>
  );
}

function Card(props: { compact?: boolean; title: React.ReactNode; note: string | null; children?: React.ReactNode }) {
  return (
    <div className={props.compact ? "cl-card offer-compact" : "cl-card"}>
      <div className="offer-label"><Icon name="users" />Membership</div>
      <div className="cl-card-title" role="status">{props.title}</div>
      {props.note ? <p className="cl-card-note">{props.note}</p> : null}
      {props.children}
    </div>
  );
}
