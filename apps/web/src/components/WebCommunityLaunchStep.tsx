import { useEffect, useRef, useState } from "react";

import { formatPlanPrice } from "../../../../shared/accountCommerce";
import { fetchCommunityLanding } from "../../../../shared/cloudCommunityLandingGateway";
import { tryCopyTextToClipboard } from "../../../../shared/chatUi";
import { fetchCloudCommunitySettings } from "../../../../shared/cloudCommunityAdminGateway";
import { registerCloudConnectedApp } from "../../../../shared/cloudConnectedAppsGateway";
import { communityPageAddress } from "../../../../shared/communitySlug";
import { buildConnectedAppSetupPrompt } from "../../../../shared/connectedAppSetupPrompt";
import { buildPolynetMcpSetupForOrigin } from "../../../../shared/polynetMcpSetup";
import { announceCommunityAppLinksChanged } from "../controllers/communityAppLinks";
import { KitStartLaunch, type LaunchConnectedAppResult } from "../v1/KitStartCommunity";
import { WebBlockingSetupModal } from "./WebBlockingSetupModal";
import { useAppInstallPrompt } from "./useAppInstallPrompt";

type LaunchCommunity = {
  id: string;
  slug: string;
  name: string;
  one_liner?: string | null;
  avatar_url?: string | null;
  avatar_focus_x?: number | null;
  avatar_focus_y?: number | null;
  avatar_zoom?: number | null;
  banner_url?: string | null;
  banner_focus_x?: number | null;
  banner_focus_y?: number | null;
  banner_zoom?: number | null;
};

export type WebCommunityLaunchStepProps = {
  community: LaunchCommunity;
  hostName: string | null;
  hostAvatarUrl: string | null;
  hostAvatarFocusX?: number | null;
  hostAvatarFocusY?: number | null;
  hostAvatarZoom?: number | null;
  ensureSession: () => Promise<unknown | null>;
  // Marks setup finished and opens the community.
  onComplete: () => Promise<boolean>;
};

// Creation persists the offer. Always re-read it, including when resuming on another device.
export function WebCommunityLaunchStep(props: WebCommunityLaunchStepProps) {
  const [saving, setSaving] = useState(true);
  const [shareReady, setShareReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [listed, setListed] = useState(false);
  const [annualCents, setAnnualCents] = useState<number | null>(null);
  const [monthlyCents, setMonthlyCents] = useState<number | null>(null);
  const [opening, setOpening] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"invite" | "ai" | "appSecret" | "webhookSecret" | "appPrompt" | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const [connectedApp, setConnectedApp] = useState<LaunchConnectedAppResult | null>(null);
  const [connectingApp, setConnectingApp] = useState(false);
  const [connectAppError, setConnectAppError] = useState<string | null>(null);
  const ensureSessionRef = useRef(props.ensureSession);
  ensureSessionRef.current = props.ensureSession;
  const communityId = props.community.id;
  const slug = props.community.slug;
  const install = useAppInstallPrompt(communityId, slug, () => ensureSessionRef.current());
  const convexUrl = String((import.meta as any).env?.VITE_CONVEX_URL ?? "");
  const apiOrigin = convexUrl ? convexUrl.replace(".convex.cloud", ".convex.site") : "";

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const copyValue = async (
    key: "invite" | "ai" | "appSecret" | "webhookSecret" | "appPrompt",
    text: string,
  ) => {
    try {
      const ok = await tryCopyTextToClipboard(text);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      if (ok) {
        setCopiedKey(key);
        copiedTimerRef.current = window.setTimeout(() => {
          setCopiedKey((current) => (current === key ? null : current));
          copiedTimerRef.current = null;
        }, 2200);
      } else {
        setCopiedKey(null);
      }
    } catch {
      setCopiedKey(null);
    }
  };

  useEffect(() => {
    let cancelled = false;
    setSaving(true);
    setShareReady(false);
    setError(null);
    setNote(null);
    void (async () => {
      try {
        const session = await ensureSessionRef.current();
        if (!session) throw new Error("session");
        const saved = await fetchCloudCommunitySettings({ session, communityId });
        if (!saved || saved.community_id !== communityId || saved.slug !== slug || !saved.entry_policy) throw new Error("settings");
        if (cancelled) return;
        setListed(saved.visibility === "published");
        setAnnualCents(saved.pricing.annual_amount_base_units);
        setMonthlyCents(saved.pending_monthly_cents ?? saved.pricing.monthly_amount_base_units);
        if (saved.pending_monthly_cents != null) {
          setNote(`Your $${(saved.pending_monthly_cents / 100).toFixed(2)} monthly price is saved. Joining is paused. Open your community, then go to Settings → Plans and pricing to finish payouts and activate your price or choose free approval.`);
          return;
        }
        const paid = saved.entry_policy === "paid_subscription";
        if (paid !== (saved.pricing.mode !== "free")) throw new Error("price");
        const page = await fetchCommunityLanding(null, slug);
        if (cancelled) return;
        const gate = paid ? "checkout" : saved.entry_policy === "approval" ? "request_access" : "join";
        const amount = saved.pricing.monthly_amount_base_units ?? saved.pricing.annual_amount_base_units;
        const price = formatPlanPrice({ amount_base_units: amount, currency: "usd", currency_decimals: 2, billing_period: null });
        if (!page?.available || page.community.id !== communityId || page.gate !== gate ||
          page.listed !== (saved.visibility === "published") ||
          (paid && !page.plans.some(plan => plan.plan === null && plan.billing_period === saved.pricing.mode && plan.price === price))) {
          throw new Error("offer_unavailable");
        }
        const admission = paid ? `${price} per ${saved.pricing.mode === "annual" ? "year" : "month"}.` : saved.entry_policy === "approval" ? "Free with host approval." : "Free to join.";
        setNote(admission + (saved.listing_requested ? " Link only. Finish your Discover listing in Settings → General." : saved.visibility === "published" ? " Listed in Discover." : " Available by link only."));
        setShareReady(true);
      } catch {
        if (!cancelled) setError("We couldn’t verify your offer. Check again before sharing.");
      } finally {
        if (!cancelled) setSaving(false);
      }
    })();
    return () => { cancelled = true; };
  }, [communityId, slug, attempt]);

  const copy = () => {
    if (shareReady && !saving) void copyValue("invite", `https://${communityPageAddress(slug)}`);
  };
  const copyAiSetup = async () => {
    const setup = buildPolynetMcpSetupForOrigin(window.location.origin, {
      community: { name: props.community.name, slug },
    });
    await copyValue("ai", setup.setupBundle);
  };
  const connectApp = async (input: { name: string; appUrl: string }) => {
    if (connectingApp) return;
    setConnectingApp(true);
    setConnectAppError(null);
    try {
      const session = await ensureSessionRef.current();
      if (!session) throw new Error("session");
      const result = await registerCloudConnectedApp({
        session,
        communityId,
        name: input.name,
        appUrl: input.appUrl || undefined,
      });
      setConnectedApp({
        appId: result.app_id,
        name: input.name,
        appUrl: input.appUrl || null,
        secret: result.secret,
        webhookSigningSecret: result.webhook_signing_secret ?? null,
      });
      announceCommunityAppLinksChanged();
    } catch (failure) {
      const code = String((failure as Error)?.message ?? "");
      setConnectAppError(
        code.includes("connected_app_url_invalid")
          ? "Use your app's public https address."
          : code.includes("name_required")
            ? "Give your app a name."
            : "Couldn't connect your app. You can add it in Settings anytime.",
      );
    } finally {
      setConnectingApp(false);
    }
  };
  const copyAppSecret = async () => {
    if (!connectedApp) return;
    await copyValue("appSecret", connectedApp.secret);
  };
  const copyWebhookSecret = async () => {
    if (!connectedApp?.webhookSigningSecret) return;
    await copyValue("webhookSecret", connectedApp.webhookSigningSecret);
  };
  const copyAppPrompt = async () => {
    if (!connectedApp || !apiOrigin || saving) return;
    const prompt = buildConnectedAppSetupPrompt({
      clientKind: "confidential",
      communityName: props.community.name,
      communitySlug: slug,
      appName: connectedApp.name,
      appId: connectedApp.appId,
      apiOrigin,
      appOrigin: window.location.origin,
      hasWebhook: false,
      communityUrl: `${window.location.origin}/c/${encodeURIComponent(slug)}`,
      hasAppLink: Boolean(connectedApp.appUrl),
      tiers:
        monthlyCents && monthlyCents > 0
          ? [{ key: "member", name: `Member ($${(monthlyCents / 100).toFixed(2)}/mo)`, grants: [] }]
          : [],
    });
    await copyValue("appPrompt", prompt);
  };
  const open = async () => {
    if (opening) return;
    setOpening(true);
    setError(null);
    try {
      if (!(await props.onComplete())) setError("The community couldn't be opened. Try again.");
    } catch {
      setError("The community couldn't be opened. Try again.");
    } finally {
      setOpening(false);
    }
  };

  return (
    <WebBlockingSetupModal titleId="community-launch-title" busy={saving || opening} size="wide" className="create-community-modal builder-create-modal is-kit-start">
      <KitStartLaunch
        titleId="community-launch-title"
        card={{
          slug,
          name: props.community.name,
          oneLiner: String(props.community.one_liner ?? ""),
          avatarUrl: props.community.avatar_url ?? null,
          avatarFocusX: props.community.avatar_focus_x ?? null,
          avatarFocusY: props.community.avatar_focus_y ?? null,
          avatarZoom: props.community.avatar_zoom ?? null,
          bannerUrl: props.community.banner_url ?? null,
          bannerFocusX: props.community.banner_focus_x ?? null,
          bannerFocusY: props.community.banner_focus_y ?? null,
          bannerZoom: props.community.banner_zoom ?? null,
          monthlyCents,
          annualCents,
          hostName: props.hostName,
          hostAvatarUrl: props.hostAvatarUrl,
          hostAvatarFocusX: props.hostAvatarFocusX ?? null,
          hostAvatarFocusY: props.hostAvatarFocusY ?? null,
          hostAvatarZoom: props.hostAvatarZoom ?? null,
        }}
        listed={listed}
        saving={saving}
        shareReady={shareReady}
        onRetry={() => setAttempt(value => value + 1)}
        note={note}
        error={error}
        opening={opening}
        copied={copiedKey === "invite"}
        onCopy={copy}
        aiCopied={copiedKey === "ai"}
        onCopyAiSetup={() => void copyAiSetup()}
        appInstall={install}
        connectedApp={connectedApp}
        connectingApp={connectingApp}
        connectAppError={connectAppError}
        appSecretCopied={copiedKey === "appSecret"}
        webhookSecretCopied={copiedKey === "webhookSecret"}
        appPromptCopied={copiedKey === "appPrompt"}
        onConnectApp={connectApp}
        onCopyAppSecret={() => void copyAppSecret()}
        onCopyWebhookSecret={() => void copyWebhookSecret()}
        onCopyAppPrompt={apiOrigin && shareReady && !saving ? () => void copyAppPrompt() : undefined}
        onOpen={() => void open()}
      />
    </WebBlockingSetupModal>
  );
}
