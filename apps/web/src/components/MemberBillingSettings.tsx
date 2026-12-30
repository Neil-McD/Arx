import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { resolveAuthSubject, type AuthSessionLike } from "../../../../shared/authSession";
import { leaveCloudCommunity } from "../../../../shared/cloudCommunityAdminGateway";
import { openCloudMemberBilling, stopCloudRefundedRenewal } from "../../../../shared/cloudCommunityPlanChangeGateway";
import { leaveCloudPod } from "../../../../shared/cloudCommunityPodsGateway";
import { useLiveQuery } from "../../../../shared/liveQuery";
import type { MemberSubscription, MembershipRefund } from "../../../../shared/memberBilling";
import { SettingsButton, SettingsGroup, SettingsNote, SettingsRow } from "./SettingsRows";

type BillingProps = {
  session: unknown;
  ensureSession?: (session: any) => Promise<unknown>;
  communityId?: string;
  freeLeave?: ReactNode;
};

const dateLabel = (value: number) => new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

type BillingRow = MemberSubscription | MembershipRefund;

function billingDetail(bill: BillingRow, confirming: boolean) {
  if (bill.status === "payment_hold") {
    if (bill.fullRefundAt) {
      const receipt = "Stripe confirmed a full refund on " + dateLabel(bill.fullRefundAt) + ". Paid access from this payment ended. ";
      if (confirming) return receipt + "Stop future renewals for this subscription? This won’t issue another refund.";
      if (bill.cancellation === "confirmed") return receipt + "Renewal stopped.";
      if (bill.cancellation === "pending") return receipt + "Waiting for Stripe to confirm the stop.";
      if (bill.cancellation === "failed") return receipt + "Stripe hasn’t confirmed the stop. Another charge is possible. Try again.";
      return receipt + "The refund alone doesn’t stop renewal. Stripe may charge again.";
    }
    if (confirming) return "Stop future renewals? Paid access will stay on hold.";
    if (bill.cancellation === "confirmed") return "Renewal stopped. Paid access is on hold.";
    if (bill.cancellation === "pending") return "Paid access is on hold. Waiting for Stripe to confirm cancellation.";
    if (bill.cancellation === "failed") return "Paid access is on hold. Stripe hasn’t confirmed cancellation. Try again.";
    return "Paid access is on hold. Stripe may still renew this membership.";
  }
  const end = bill.periodEnd ? dateLabel(bill.periodEnd) : null;
  const overdue = bill.periodEnd !== null && bill.periodEnd <= Date.now();
  const balance = bill.status === "past_due" ? "Your last payment failed. " : "";
  const term = !end ? "Check status for the end date." : overdue ? "The last recorded period has ended."
    : balance ? "Current billing period ends " + end + "." : "You keep paid access until " + end + ".";
  if (confirming) {
    return (!end ? "Stripe hasn’t confirmed the end date." : term) +
      (balance ? " This does not clear an outstanding invoice." : " Stopping renewal won’t refund past payments.");
  }
  if (bill.cancellation === "failed") return balance + "Stripe hasn’t confirmed cancellation. Try again before the next charge.";
  if (bill.cancellation === "pending") return balance + "Cancellation requested. Waiting for Stripe to confirm. " + term;
  if (bill.cancellation === "confirmed") return balance + "Renewal stopped. " + term;
  if (balance) return balance + "Open Stripe to review the unpaid invoice.";
  if (!end || overdue) return "We need to check your current billing period with Stripe.";
  return "Renews " + end + ".";
}

export function MemberBillingRow({ bill, session, ensureSession }: BillingProps & { bill: BillingRow }) {
  // Do not follow an earlier account's Stripe link after switching users,
  // leaving Billing or receiving a newer version of this subscription.
  const subject = resolveAuthSubject(session as AuthSessionLike);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    return () => controller.abort();
  }, [subject, bill.id, bill.updatedAt]);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState<"payment" | "refresh" | "stop" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopSent, setStopSent] = useState(false);
  const [checked, setChecked] = useState(false);
  const seller = "handle" in bill;
  const label = seller ? "@" + bill.handle : bill.fullRefundAt ? bill.title : bill.title + " · " + new Intl.NumberFormat(undefined, {
    style: "currency", currency: bill.currency, minimumFractionDigits: 0, maximumFractionDigits: bill.decimals,
  }).format(bill.amount / 10 ** bill.decimals) + (bill.period === "annual" ? "/year" : "/month");
  const run = async (mode: "payment" | "refresh" | "stop") => {
    const signal = active.current?.signal;
    if (busy || stopSent || !signal || signal.aborted || (seller && mode !== "stop")) return;
    setBusy(mode);
    setError(null);
    setChecked(false);
    try {
      const current = ensureSession ? await ensureSession(session) : session;
      if (signal.aborted) return;
      if (!subject || subject !== resolveAuthSubject(current as AuthSessionLike)) throw new Error("auth_subject_required");
      const { id, updatedAt, communityId } = bill;
      if (mode === "stop") {
        if (seller) {
          await stopCloudRefundedRenewal({ session: current, communityId, id, updatedAt, fullRefundAt: bill.fullRefundAt });
        } else if (bill.channelId) {
          await leaveCloudPod({ session: current, communityId, channelId: bill.channelId, expectedPaymentId: id });
        } else {
          const result = await leaveCloudCommunity({ session: current, communityId, expectedBilling: { id, updatedAt } });
          if (!("access_until" in result)) throw new Error("member_billing_changed");
        }
        if (signal.aborted) return;
        if (seller || !bill.channelId) setStopSent(true);
        setConfirm(false);
      } else {
        const { url } = await openCloudMemberBilling({ session: current, id, updatedAt, mode });
        if (signal.aborted) return;
        if (url) window.location.assign(url);
        else setChecked(true);
      }
    } catch (failure) {
      const message = String((failure as Error)?.message ?? "");
      setError(message.includes("member_billing_changed") ? "Your billing details changed. Review the latest details before trying again."
        : message.includes("auth_subject_required") ? "Sign in again to manage this payment."
          : mode === "stop" ? "We couldn’t confirm the request. Check your status before trying again."
            : mode === "refresh" ? "We couldn’t verify this subscription. Try again or contact the community host."
              : "We couldn’t open Stripe. Try again or contact the community host.");
    } finally { setBusy(null); }
  };
  const held = bill.status === "payment_hold";
  const canStop = !stopSent && (!bill.cancellation || bill.cancellation === "failed");
  const needsCheck = !held && (error || bill.cancellation || bill.status === "past_due" || !bill.periodEnd || bill.periodEnd <= Date.now());
  return (
    <SettingsRow label={label} stacked help={
      <span aria-live="polite">
        {billingDetail(stopSent ? { ...bill, cancellation: "pending" } : bill, confirm)}
        {checked ? <span> Checked with Stripe.</span> : null}
        {error ? <span className="settings-v1-error" role="alert"> {error}</span> : null}
      </span>
    }>
      {confirm ? <>
        <SettingsButton disabled={!!busy} onClick={() => { setConfirm(false); setError(null); }}>Keep renewal</SettingsButton>
        <SettingsButton disabled={!!busy} onClick={() => void run("stop")}>{busy === "stop" ? "Sending…" : "Confirm cancellation"}</SettingsButton>
      </> : <>
        {!held && !stopSent && (!bill.cancellation || bill.status === "past_due") && (
          <SettingsButton disabled={!!busy} onClick={() => void run("payment")}>
            {busy === "payment" ? "Opening Stripe…" : bill.status === "past_due" ? "Fix payment" : "Manage payment"}
          </SettingsButton>
        )}
        {!held && needsCheck && (
          <SettingsButton disabled={!!busy} onClick={() => void run("refresh")}>{busy === "refresh" ? "Checking…" : "Check status"}</SettingsButton>
        )}
        {canStop && (
          <SettingsButton variant="quiet" disabled={!!busy} onClick={() => { setConfirm(true); setChecked(false); setError(null); }}>
            {bill.cancellation === "failed" ? "Retry cancellation" : "Stop renewing"}
          </SettingsButton>
        )}
      </>}
    </SettingsRow>
  );
}

export function MembershipRefundSettings(props: BillingProps & { communityId: string }) {
  const authSubject = resolveAuthSubject(props.session as AuthSessionLike);
  const [open, setOpen] = useState(false);
  const { data, error } = useLiveQuery<MembershipRefund[]>(props.session, "communityMemberBilling:listMembershipRefunds",
    open && authSubject ? { authSubject, communityId: props.communityId } : null);
  return <>
    <SettingsRow label="Membership refunds" help="Issue the refund in Stripe. For an existing member, review renewal separately after a full refund.">
      <SettingsButton onClick={() => setOpen(value => !value)}>{open ? "Hide refunds" : "Review refunds"}</SettingsButton>
    </SettingsRow>
    {open && (error ? <SettingsNote tone="error">Refunds couldn’t load. Check payments and renewals in Stripe.</SettingsNote>
      : !data ? <SettingsNote>Loading refunds…</SettingsNote>
      : !data.length ? <SettingsNote>No confirmed full refunds to review here. Check Stripe for pending or partial refunds.</SettingsNote>
      : <>
        <SettingsNote>Recent full refunds for existing memberships. Leave renewal unchanged for a refund only, or stop it below.</SettingsNote>
        {data.map(bill => <MemberBillingRow {...props} key={authSubject + ":" + bill.id + ":" + bill.updatedAt} bill={bill} />)}
      </>)}
  </>;
}

export function MemberBillingSettings(props: BillingProps) {
  const authSubject = props.session ? resolveAuthSubject(props.session as AuthSessionLike) : null;
  const { data, error } = useLiveQuery<MemberSubscription[]>(props.session, "communityMemberBilling:listMySubscriptions",
    authSubject ? { authSubject, ...(props.communityId ? { communityId: props.communityId } : {}) } : null);
  if (!authSubject) return <SettingsNote>Sign in to manage your payments.</SettingsNote>;
  if (error) return <SettingsNote tone="error">Billing couldn’t load. Reload this page to try again.</SettingsNote>;
  if (!data) return <SettingsNote>Loading billing…</SettingsNote>;
  if (!data.length) return props.freeLeave ?? <SettingsNote>You have no paid community or pod subscriptions here.</SettingsNote>;
  return (<>
    <SettingsGroup label={props.communityId ? "Membership billing" : "Memberships and pods"}>
      {data.map(bill => <MemberBillingRow {...props} key={authSubject + ":" + bill.id + ":" + bill.updatedAt} bill={bill} />)}
    </SettingsGroup>
    {data.every(bill => bill.status === "payment_hold" && bill.cancellation === "confirmed") ? props.freeLeave : null}
  </>);
}
