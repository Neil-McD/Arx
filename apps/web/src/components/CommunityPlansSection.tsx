import { isPlanOrPodPrice, usdPriceCents } from "../../../../shared/communityPricing";
// Plans (one door, slice 1): the levels of membership a builder sells, one
// at a time per member, each with the grants a connected app reads. The base
// membership's price stays in Pricing (below it); here it gets a name and grants.
// A plan can include pods: whoever holds it has a seat in each.
import { announceCommunityPlansChanged } from "../controllers/communityAppLinks";
import { useCallback, useEffect, useState } from "react";
import {
  archiveCloudCommunityTier,
  fetchCloudCommunityPlanSettings,
  type CommunityPlanSettings,
  saveCloudCommunityTier,
  type CloudCommunityTier,
} from "../../../../shared/cloudCommunityTiersGateway";
import { fetchCloudCommunityPods, type CloudCommunityPod } from "../../../../shared/cloudCommunityPodsGateway";
import { SettingsButton, SettingsCheckbox, SettingsGroup, SettingsNote, SettingsRow, SettingsSelect } from "./SettingsRows";

type Draft = { key: string | null; base: boolean; name: string; price: string; grants: string; pods: string[]; privateApp?: string; externalApp?: string; closePaidJoins?: boolean };

const money = (cents: number | null) => (cents === null ? "Not set" : `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}/month`);

export function CommunityPlansSection(props: { communityId: string; session: unknown; ensureSession: (session: any) => Promise<any | null> }) {
  const [settings, setSettings] = useState<CommunityPlanSettings | null>(null);
  const tiers = settings?.tiers;
  const app = settings?.private_checkout_app;
  const [pods, setPods] = useState<CloudCommunityPod[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const availablePods = draft?.externalApp ? pods.filter(p => p.visibility === "hidden" && !p.price) : pods;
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

  const save = async () => {
    if (!draft || busy) return;
    setBusy(true);
    setError(null);
    try {
      const session = await props.ensureSession(props.session);
      if (!session) return;
      const cents = usdPriceCents(draft.price);
      if (!draft.base && !draft.externalApp && !isPlanOrPodPrice(cents)) throw new Error("community_tier_price_invalid");
      if (draft.externalApp && (!draft.closePaidJoins || !draft.grants.trim() || draft.pods.length !== 1))
        throw new Error("community_checkout_app_unavailable");
      if (draft.privateApp && (app?.id !== draft.privateApp || !draft.grants.trim() || !draft.pods.length))
        throw new Error("community_checkout_app_unavailable");
      await saveCloudCommunityTier({
        session, communityId: props.communityId, name: draft.name,
        grants: draft.grants.split(/[\s,]+/), ...(draft.key ? { key: draft.key } : {}),
        ...(draft.base || draft.externalApp || cents === null ? {} : { monthlyAmountBaseUnits: cents }),
        podChannelIds: draft.pods,
        exclusiveCheckoutAppId: draft.privateApp,
        externalAppId: draft.externalApp, closePaidJoins: draft.closePaidJoins,
      });
      setDraft(null);
      await load();
      announceCommunityPlansChanged();
    } catch (failure) {
      const code = String((failure as Error)?.message ?? "");
      setError(code.includes("community_checkout_pending") ? "An earlier checkout still needs confirmation. No plan was created. Check Stripe before trying again."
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
        {settings?.paid_joins_closed ? <SettingsNote>New paid joins and plan switches are closed. Current subscriptions continue. Stopping an external plan keeps checkout closed.</SettingsNote> : null}
        {settings?.private_plan ? <SettingsNote>New purchases require app approval. Existing members keep their plans. Stopping sales keeps other checkout links closed.</SettingsNote> : null}
        {live.map((tier) => {
          const includes = podNames(tier.pod_channel_ids);
          return (
            <SettingsRow key={tier.key} label={tier.name}
              help={<>
                {tier.external_app_id
                  ? `External checkout · ${settings?.external_apps?.find(a => a.id === tier.external_app_id)?.name ?? "App unavailable"} · ${tier.key}`
                  : <>{money(tier.monthly_amount_base_units)}{tier.base ? " (the base price, below)" : ""}</>}
                {" · "}{tier.members} {tier.members === 1 ? "member" : "members"}
                <br />Grants: {["community", ...tier.grants].join(", ")}{includes.length ? <><br />Includes: {includes.join(", ")}</> : null}
              </>}>
              {!tier.external_app_id && <SettingsButton disabled={busy || Boolean(draft)} onClick={() => edit(tier)}>Edit</SettingsButton>}
              {tier.base ? null : <SettingsButton variant="quiet" disabled={busy || Boolean(draft)} onClick={() => void archive(tier.key)}>Stop selling</SettingsButton>}
            </SettingsRow>
          );
        })}
        {draft || (settings?.paid_joins_closed && !settings.external_apps?.length) ? null : (
          <SettingsRow label="Add a plan" help="Choose where members pay and what they get.">
            <SettingsButton onClick={() => { setError(null); setDraft({ key: null, base: false, name: "", price: "", grants: "", pods: [], externalApp: settings?.paid_joins_closed ? settings.external_apps?.[0]?.id : undefined }); }}>Add plan</SettingsButton>
          </SettingsRow>
        )}
      </SettingsGroup>
      {!draft && error ? <SettingsNote tone="error">{error}</SettingsNote> : null}
      {draft ? (
        <SettingsGroup label={draft.key ? `Edit ${live.find((tier) => tier.key === draft.key)?.name ?? "plan"}` : "New plan"}>
          <SettingsRow label="Name" htmlFor="plan-name">
            <input id="plan-name" className="settings-v1-input" value={draft.name} maxLength={40} placeholder="e.g. Setter" autoFocus
              onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
          </SettingsRow>
          {!draft.key && settings?.external_apps?.length ? (
            <SettingsRow label="Checkout" htmlFor="plan-checkout" help={draft.externalApp
              ? "Your app handles payment, renewals and refunds. No Polynet price or fee. The app, grants and pod are fixed once saved."
              : "Members pay through Polynet with Stripe."}>
              <SettingsSelect id="plan-checkout" value={draft.externalApp ?? ""}
                onChange={event => setDraft({ ...draft, privateApp: undefined, externalApp: event.target.value || undefined,
                  closePaidJoins: false, pods: [], price: "" })}>
                {!settings.paid_joins_closed && <option value="">Stripe checkout</option>}
                {settings.external_apps.map(a => <option key={a.id} value={a.id}>External checkout · {a.name}</option>)}
              </SettingsSelect>
            </SettingsRow>
          ) : null}
          {draft.base || draft.externalApp ? null : (
            <SettingsRow label="Monthly price" htmlFor="plan-price">
              <span className="settings-v1-prefixed"><span aria-hidden="true">$</span>
                <input id="plan-price" className="settings-v1-input" inputMode="decimal" placeholder="197" value={draft.price}
                  onChange={(event) => setDraft({ ...draft, price: event.target.value })} />
              </span>
            </SettingsRow>
          )}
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
          {draft.externalApp ? (
            <SettingsRow label="Paid joins" help="Existing billing and access continue. We check older checkouts with Stripe first. Any unresolved payment blocks setup. Stopping sales later keeps checkout closed." stacked>
              <SettingsCheckbox label="Close new Polynet paid joins and plan switches for this community" checked={Boolean(draft.closePaidJoins)}
                onChange={checked => setDraft({ ...draft, closePaidJoins: checked })} />
            </SettingsRow>
          ) : !draft.key && app ? (
            <SettingsRow label="Private checkout" help="This closes other paid joins and plan switches across this community. Existing members keep their benefits. We’ll check older sessions with Stripe and mark confirmed expirations here." stacked>
              <SettingsCheckbox label={`Require ${app.name} approval for all new purchases`} checked={draft.privateApp === app.id}
                onChange={(checked) => setDraft({ ...draft, privateApp: checked ? app.id : undefined })} />
            </SettingsRow>
          ) : null}
          <SettingsRow label="" help={error ? <span className="settings-v1-error" role="alert">{error}</span> : undefined}>
            <SettingsButton variant="quiet" onClick={() => { setDraft(null); setError(null); }}>Cancel</SettingsButton>
            <SettingsButton variant="primary" disabled={busy || !draft.name.trim() || Boolean(draft.externalApp && (!draft.closePaidJoins || !draft.grants.trim() || !draft.pods.length))} onClick={() => void save()}>{busy ? "Saving…" : draft.privateApp || draft.externalApp ? "Save and close other checkouts" : "Save plan"}</SettingsButton>
          </SettingsRow>
        </SettingsGroup>
      ) : null}
    </>
  );
}
