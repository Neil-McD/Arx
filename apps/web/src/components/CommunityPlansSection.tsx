import { isPlanOrPodPrice, usdPriceCents } from "../../../../shared/communityPricing";
// Plans (one door, slice 1): the levels of membership a builder sells, one
// at a time per member, each with the grants a connected app reads. The base
// membership's price stays in Pricing (below it); here it gets a name and grants.
// A plan can include pods: whoever holds it has a seat in each.
import { announceCommunityPlansChanged } from "../controllers/communityAppLinks";
import { useCallback, useEffect, useState } from "react";
import {
  archiveCloudCommunityTier, connectBillingSource, manageBillingSource,
  fetchCloudCommunityPlanSettings,
  type CommunityPlanSettings,
  saveCloudCommunityTier,
  type CloudCommunityTier,
} from "../../../../shared/cloudCommunityTiersGateway";
import { fetchCloudCommunityPods, type CloudCommunityPod } from "../../../../shared/cloudCommunityPodsGateway";
import { SettingsButton, SettingsCheckbox, SettingsGroup, SettingsNote, SettingsRow, SettingsSelect } from "./SettingsRows";

type Draft = { key: string | null; base: boolean; name: string; price: string; grants: string; pods: string[]; privateApp?: string; externalApp?: string; closePaidJoins?: boolean;
  provider?: "stripe" | "whop"; offer?: string; credential?: string; webhook?: string;
  replace?: NonNullable<CloudCommunityTier["sync"]> };

const money = (cents: number | null) => (cents === null ? "Not set" : `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}/month`);

export function CommunityPlansSection(props: { communityId: string; session: unknown; ensureSession: (session: any) => Promise<any | null> }) {
  const [settings, setSettings] = useState<CommunityPlanSettings | null>(null);
  const tiers = settings?.tiers;
  const app = settings?.private_checkout_app;
  const [draft, setDraft] = useState<Draft | null>(null);
  const fixedProvider = settings?.sync_provider;
  const whopMode = settings?.whop_environment === "sandbox" || settings?.whop_environment === "live"
    ? settings.whop_environment : null;
  const whopLabel = whopMode === "sandbox" ? "Whop sandbox" : whopMode === "live" ? "Whop live" : "Whop unavailable";
  const whopStatus = whopMode === "sandbox" ? "Whop imports test memberships only."
    : whopMode === "live" ? "Whop handles new purchases." : "Whop sync is unavailable.";
  const whopUnavailable = draft?.provider === "whop" && !whopMode;
  const fixedApp = settings?.checkout_app_id;
  const closed = Boolean(settings?.paid_joins_closed);
  const external = Boolean(draft?.provider || draft?.externalApp);
  const closureRequired = external && !closed && !draft?.replace;
  const [pods, setPods] = useState<CloudCommunityPod[]>([]);
  const availablePods = draft?.externalApp ? pods.filter(p => p.visibility === "hidden" && !p.price) : pods;
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const session = await props.ensureSession(props.session);
      if (session) setSettings(await fetchCloudCommunityPlanSettings({ session, communityId: props.communityId }));
    } catch { setSettings(null); }
    try {
      const session = await props.ensureSession(props.session);
      if (session) setPods((await fetchCloudCommunityPods({ session, communityId: props.communityId })).pods);
    } catch { setPods([]); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.communityId]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => { setDraft(null); setSettings(null); setNotice(""); }, [props.communityId]);

  const manage = async (id: string, operation: "disconnect" | "refresh") => {
    if (busy || (operation === "disconnect" && !window.confirm("Remove this plan and its access for all buyers? Their subscriptions will continue at the provider. Other access stays in place."))) return;
    setBusy(true);
    setError(null);
    try {
      const session = await props.ensureSession(props.session);
      if (!session) return;
      await manageBillingSource({ session, communityId: props.communityId, id, operation });
      setNotice(operation === "refresh" ? "Sync requested. Check the status again in a moment." : "Disconnected. Removing access from this plan.");
      await load();
      announceCommunityPlansChanged();
    } catch { setError("Couldn’t update the connection. Try again."); } finally { setBusy(false); }
  };

  const save = async () => {
    if (!draft || busy || whopUnavailable || (closureRequired && !draft.closePaidJoins)) return;
    setBusy(true);
    setError(null);
    try {
      const session = await props.ensureSession(props.session);
      if (!session) return;
      if (draft.provider) {
        await connectBillingSource({
          session, communityId: props.communityId, name: draft.name, grants: draft.grants.split(/[\s,]+/).filter(Boolean),
          podChannelIds: draft.pods, provider: draft.provider, offer: draft.offer!.trim(), key: draft.credential!.trim(),
          webhook: draft.webhook?.trim() || undefined, replace: draft.replace?.id, closePaidJoins: true,
        });
        setDraft(null);
        setNotice("Connected. Imports run in the background. Check status here.");
        await load();
        announceCommunityPlansChanged();
        return;
      }
      const cents = usdPriceCents(draft.price);
      if (!draft.base && !draft.externalApp && !isPlanOrPodPrice(cents)) throw new Error("community_tier_price_invalid");
      if (draft.externalApp && (!draft.grants.trim() || draft.pods.length !== 1))
        throw new Error("community_checkout_app_unavailable");
      if (draft.privateApp && (app?.id !== draft.privateApp || !draft.grants.trim() || !draft.pods.length))
        throw new Error("community_checkout_app_unavailable");
      await saveCloudCommunityTier({
        session, communityId: props.communityId, name: draft.name,
        grants: draft.grants.split(/[\s,]+/), ...(draft.key ? { key: draft.key } : {}),
        ...(draft.base || draft.externalApp || cents === null ? {} : { monthlyAmountBaseUnits: cents }),
        podChannelIds: draft.pods,
        exclusiveCheckoutAppId: draft.privateApp,
        externalAppId: draft.externalApp, closePaidJoins: draft.externalApp ? true : undefined,
      });
      setDraft(null);
      await load();
      announceCommunityPlansChanged();
    } catch (failure) {
      const code = String((failure as Error)?.message ?? "");
      setError(code.includes("community_checkout_pending") ? "An earlier checkout still needs confirmation. No plan was created. Check Stripe before trying again."
        : code.includes("external_offer_in_use") ? "This offer is already connected. Choose a different offer."
        : code.includes("external_offer_unverified") ? "Check the offer ID, key permissions and signing secret. No changes saved."
        : code.includes("community_checkout_app_unavailable") && draft.provider ? "Use a new plan name and check that this community allows outside billing."
        : code.includes("community_checkout_app_unavailable") ? "Check the app connection, use a new plan name, enter its grants and include a private pod."
        : code.includes("community_existing_plan_terms") ? "The grants and pods for this private plan are fixed for existing members."
        : code.includes("grant_invalid") ? "Grants are short lowercase names like de:setter (not \"community\" or pod:…)."
        : code.includes("price_invalid") ? "Enter $1 to $10,000 a month with up to two decimal places."
          : code.includes("name_required") ? "Give the plan a name."
            : code.includes("tier_pod_invalid") ? "That pod isn't open any more. Pick from the list." : "Couldn't save. Try again.");
    } finally { setBusy(false); }
  };

  const archive = async (key: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const session = await props.ensureSession(props.session);
      if (session) await archiveCloudCommunityTier({ session, communityId: props.communityId, key });
      await load();
      announceCommunityPlansChanged();
    } catch { setError("Couldn't stop selling it. Try again."); } finally { setBusy(false); }
  };

  if (!tiers) return null;
  const live = tiers.filter((tier) => !tier.archived);
  const podNames = (ids: string[] | undefined) => (ids ?? []).map((id) => pods.find((pod) => pod.channel_id === id)?.name ?? "a pod");
  const edit = (tier: CloudCommunityTier) => {
    setError(null);
    setDraft({ key: tier.key, base: tier.base, name: tier.name, price: tier.monthly_amount_base_units === null ? "" : String(tier.monthly_amount_base_units / 100), grants: tier.grants.join(", "), pods: tier.pod_channel_ids ?? [] });
  };
  // Design v1, rows: one row per plan; editing opens the plan's fields below.
  return (
    <>
      <SettingsGroup label="Plans">
        {notice && <SettingsNote>{notice} <SettingsButton variant="quiet" onClick={() => void load()}>Check status</SettingsButton></SettingsNote>}
        {settings?.paid_joins_closed ? <SettingsNote>{fixedProvider === "whop" ? whopStatus : fixedProvider === "stripe" ? "External Stripe handles new purchases." : fixedApp ? "Your connected app handles new purchases." : "Outside checkout is paused."} Polynet paid joins and switches are closed. Existing subscriptions continue.</SettingsNote> : null}
        {settings?.private_plan ? <SettingsNote>New purchases require app approval. Existing members keep their plans. Stopping sales keeps other checkout links closed.</SettingsNote> : null}
        {live.map((tier) => {
          const includes = podNames(tier.pod_channel_ids);
          return (
            <SettingsRow key={tier.key} label={tier.name} stacked={Boolean(tier.sync)}
              help={<>
                {tier.sync ? <>{tier.sync.provider === "stripe" ? "External Stripe" : whopLabel} · {tier.sync.offer}
                  <br />{tier.sync.failed ? "Sync failed. Check permissions and retry." : tier.sync.last_success ? "Last synced " + new Date(tier.sync.last_success).toLocaleString() : "Importing buyers"}
                  {" · "}{tier.sync.webhook ? "Webhook configured" : "Periodic sync"}</> : tier.external_app_id
                  ? `External checkout · ${settings?.external_apps?.find(a => a.id === tier.external_app_id)?.name ?? "App unavailable"} · ${tier.key}`
                  : <>{money(tier.monthly_amount_base_units)}{tier.base ? " (the base price, below)" : ""}</>}
                {" · "}{tier.members} {tier.members === 1 ? "member" : "members"}
                <br />Grants: {["community", ...tier.grants].join(", ")}{includes.length ? <><br />Includes: {includes.join(", ")}</> : null}
              </>}>
              {tier.sync && settings?.can_manage_sources && <>
                <SettingsButton disabled={busy || !!draft} onClick={() => void manage(tier.sync!.id, "refresh")}>Sync now</SettingsButton>
                <SettingsButton disabled={busy || !!draft} onClick={() => {
                  setError(null);
                  setDraft({ key: tier.key, base: false, name: tier.name, price: "", grants: "", pods: [],
                    provider: tier.sync!.provider, offer: tier.sync!.offer, replace: tier.sync });
                }}>Connection</SettingsButton>
                <SettingsButton variant="quiet" disabled={busy || !!draft} onClick={() => void manage(tier.sync!.id, "disconnect")}>Disconnect</SettingsButton>
              </>}
              {!tier.sync && !tier.external_source && !tier.external_app_id && <SettingsButton disabled={busy || Boolean(draft)} onClick={() => edit(tier)}>Edit</SettingsButton>}
              {tier.base || tier.sync || tier.external_source ? null : <SettingsButton variant="quiet" disabled={busy || Boolean(draft)} onClick={() => void archive(tier.key)}>Stop selling</SettingsButton>}
            </SettingsRow>
          );
        })}
        {draft || (closed && !settings?.external_apps?.length && !settings?.can_sync) ? null : (
          <SettingsRow label="Add a plan" help="All new memberships use the same checkout.">
            <SettingsButton onClick={() => { setError(null); setDraft({ key: null, base: false, name: "", price: "", grants: "", pods: [], externalApp: fixedApp, provider: fixedProvider ?? (closed && !fixedApp ? "stripe" : undefined) }); }}>Add plan</SettingsButton>
          </SettingsRow>
        )}
      </SettingsGroup>
      {!draft && error ? <SettingsNote tone="error">{error}</SettingsNote> : null}
      {draft ? (
        <SettingsGroup label={draft.key ? `Edit ${live.find((tier) => tier.key === draft.key)?.name ?? "plan"}` : "New plan"}>
          {!draft.replace && <SettingsRow label="Name" htmlFor="plan-name">
            <input id="plan-name" className="settings-v1-input" value={draft.name} maxLength={40} placeholder="e.g. Setter" autoFocus
              onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
          </SettingsRow>}
          {!draft.key && settings?.can_sync && !fixedProvider && !fixedApp && (
            <SettingsRow label="Community checkout" htmlFor="plan-checkout" help="Choose one payment provider for all new memberships.">
              <SettingsSelect id="plan-checkout" value={draft.externalApp ? "stripe" : draft.provider ?? ""}
                onChange={event => {
                  const provider = event.target.value === "stripe" || event.target.value === "whop" ? event.target.value : undefined;
                  setDraft({ ...draft, privateApp: undefined, provider, externalApp: undefined,
                    credential: "", webhook: "", offer: "", closePaidJoins: false, pods: [], price: "" });
                }}>
                {!closed && <option value="">Stripe Connect · Sell through Polynet</option>}
                <option value="stripe">External Stripe</option>
                <option value="whop" disabled={!whopMode}>{whopLabel}</option>
              </SettingsSelect>
            </SettingsRow>
          )}
          {!draft.key && !fixedProvider && !fixedApp && (draft.provider === "stripe" || draft.externalApp) && !!settings?.external_apps?.length && (
            <SettingsRow label="Sync purchases" htmlFor="plan-sync" help={draft.externalApp
              ? "Your app reports access. The app, grants and included pod are fixed once saved."
              : "Choose your connected app if it already reports these purchases."}>
              <SettingsSelect id="plan-sync" value={draft.externalApp ?? ""}
                onChange={event => setDraft({ ...draft, provider: event.target.value ? undefined : "stripe",
                  externalApp: event.target.value || undefined, credential: "", offer: "", pods: [], closePaidJoins: false })}>
                <option value="">Read directly from Stripe</option>
                {settings.external_apps.map(a => <option key={a.id} value={a.id}>Through {a.name}</option>)}
              </SettingsSelect>
            </SettingsRow>
          )}
          {whopUnavailable && <SettingsNote tone="error">Whop is unavailable on this deployment. No credentials can be entered.</SettingsNote>}
          {draft.provider && !whopUnavailable && <>
            {draft.provider === "whop" && <SettingsNote>{whopMode === "sandbox"
              ? "Whop sandbox. Use a test variant and key from sandbox.whop.com. Only test memberships will be imported."
              : "Whop live. Use a live variant and key from whop.com. Matching buyers will receive real access."}</SettingsNote>}
            <SettingsRow label={draft.provider === "stripe" ? "Recurring price ID" : "Whop variant ID"} htmlFor="plan-offer">
              <input id="plan-offer" className="settings-v1-input" disabled={!!draft.replace} value={draft.offer ?? ""}
                placeholder={draft.provider === "stripe" ? "price_…" : "plan_…"}
                onChange={event => setDraft({ ...draft, offer: event.target.value })} />
            </SettingsRow>
            <SettingsRow label="Read-only API key" htmlFor="plan-key" help={draft.provider === "stripe"
              ? "Use a restricted key with read access to prices, subscriptions, customers, invoices and charges."
              : "Allow plan and member reads, including email."}>
              <input id="plan-key" className="settings-v1-input" type="password" autoComplete="new-password" value={draft.credential ?? ""}
                onChange={event => setDraft({ ...draft, credential: event.target.value })} />
            </SettingsRow>
            {draft.replace?.url && <>
              <SettingsRow label="Webhook URL" htmlFor="plan-endpoint" help="Optional. Add this endpoint at the provider to request faster sync." stacked>
                <input id="plan-endpoint" className="settings-v1-input" readOnly value={draft.replace.url} onFocus={event => event.target.select()} />
              </SettingsRow>
              <SettingsRow label="Signing secret" htmlFor="plan-webhook" help="Re-enter the API key above to update. Leaving the secret blank switches to periodic sync only.">
                <input id="plan-webhook" className="settings-v1-input" type="password" autoComplete="new-password" value={draft.webhook ?? ""}
                  onChange={event => setDraft({ ...draft, webhook: event.target.value })} />
              </SettingsRow>
            </>}
          </>}
          {draft.base || draft.externalApp || draft.provider ? null : (
            <SettingsRow label="Monthly price" htmlFor="plan-price">
              <span className="settings-v1-prefixed"><span aria-hidden="true">$</span>
                <input id="plan-price" className="settings-v1-input" inputMode="decimal" placeholder="197" value={draft.price}
                  onChange={(event) => setDraft({ ...draft, price: event.target.value })} />
              </span>
            </SettingsRow>
          )}
          {!draft.replace && <>
          <SettingsRow label="Grants" htmlFor="plan-grants" help="Names your app reads, comma separated.">
            <input id="plan-grants" className="settings-v1-input" placeholder="de:connect, de:setter" value={draft.grants}
              onChange={(event) => setDraft({ ...draft, grants: event.target.value })} />
          </SettingsRow>
          {draft.externalApp ? (
            <SettingsRow label="Included pod" htmlFor="plan-pod" help="Select one hidden pod with no separate price.">
              <SettingsSelect id="plan-pod" value={draft.pods[0] ?? ""}
                onChange={event => setDraft({ ...draft, pods: event.target.value ? [event.target.value] : [] })}>
                <option value="">{availablePods.length ? "Choose a pod" : "Create a hidden pod first"}</option>
                {availablePods.map(p => <option key={p.channel_id} value={p.channel_id}>{p.name} · {p.slug}</option>)}
              </SettingsSelect>
            </SettingsRow>
          ) : pods.length ? (
            <SettingsRow label="Includes pods" help="Everyone on this plan gets a seat in these, and loses it when they leave the plan." stacked>
              <div className="settings-v1-checklist">
                {pods.map((pod) => (
                  <SettingsCheckbox key={pod.channel_id} label={pod.name} checked={draft.pods.includes(pod.channel_id)}
                    onChange={(checked) => setDraft({ ...draft, pods: checked ? [...draft.pods, pod.channel_id] : draft.pods.filter((id) => id !== pod.channel_id) })} />
                ))}
              </div>
            </SettingsRow>
          ) : null}
          {closureRequired ? (
            <SettingsRow label="Switch community checkout" help="We check older payments first. Existing subscriptions continue. Disconnecting later leaves Polynet checkout closed." stacked>
              <SettingsCheckbox label="Close new Polynet paid joins and plan switches for this community" checked={Boolean(draft.closePaidJoins)}
                onChange={checked => setDraft({ ...draft, closePaidJoins: checked })} />
            </SettingsRow>
          ) : !external && !draft.key && app ? (
            <SettingsRow label="Private checkout" help="This closes other paid joins and plan switches across this community. Existing members keep their benefits. We’ll check older sessions with Stripe and mark confirmed expirations here." stacked>
              <SettingsCheckbox label={`Require ${app.name} approval for all new purchases`} checked={draft.privateApp === app.id}
                onChange={(checked) => setDraft({ ...draft, privateApp: checked ? app.id : undefined })} />
            </SettingsRow>
          ) : null}
          </>}
          <SettingsRow label="" help={error ? <span className="settings-v1-error" role="alert">{error}</span> : undefined}>
            <SettingsButton variant="quiet" onClick={() => { setDraft(null); setError(null); }}>Cancel</SettingsButton>
            <SettingsButton variant="primary" disabled={busy || whopUnavailable || !draft.name.trim() || (closureRequired && !draft.closePaidJoins) ||
              Boolean(draft.provider && (!draft.credential?.trim() || !draft.offer?.trim())) ||
              Boolean(draft.externalApp && (!draft.grants.trim() || !draft.pods.length))} onClick={() => void save()}>
              {busy ? "Saving…" : draft.replace ? "Update connection" : draft.provider ? "Connect and import" :
                draft.privateApp || closureRequired ? "Save and close other checkouts" : "Save plan"}
            </SettingsButton>
          </SettingsRow>
        </SettingsGroup>
      ) : null}
    </>
  );
}
