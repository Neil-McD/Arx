import { normalizeCommunityLifecycle } from "../shared/communityLifecycle";
import type { CommunityLike } from "./communityCore";
import { internal } from "./_generated/api";
import { buildCommunityTabPath } from "../shared/webAppRouteState";
import { MEMBER_BILLING_PATH } from "../shared/memberBilling";

function readEnv(name: string): string {
  try {
    const value = (globalThis as any)?.process?.env?.[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  } catch {
    // ignore
  }
  return "";
}

function readFirstEnv(keys: readonly string[]): string {
  for (const key of keys) {
    const value = readEnv(key);
    if (value) return value;
  }
  return "";
}

function readPublicAppBaseUrl(): string {
  const value = readFirstEnv([
    "ARX_PUBLIC_APP_URL",
    "PUBLIC_APP_URL",
    "VITE_PUBLIC_APP_URL",
    "VITE_APP_URL",
  ]).replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(value)) {
    throw new Error("public_app_url_missing");
  }
  return value;
}

function buildAppUrl(path: string): string {
  return new URL(path, `${readPublicAppBaseUrl()}/`).toString();
}

// Coalesce a burst of applications into one reminder per community and hour.
// No applicant details leave the community. The worker checks the queue again.
export async function enqueueJoinRequestAlert(ctx: any, community: CommunityLike, nowMs: number) {
  const generation = normalizeCommunityLifecycle(community).generation;
  try {
    await ctx.runMutation(internal.email.enqueueEmailJobInternal, {
      kind: "community_join_request",
      templateKey: "community_join_request",
      recipientUserId: community.ownerId,
      communityId: community._id,
      communityLifecycleGeneration: generation,
      payload: {},
      dedupeKey: `community_join_request:${community._id}:${generation}:${community.ownerId}:${Math.floor(nowMs / 3_600_000)}`,
      nowMs,
    });
  } catch (error) {
    console.error("community_join_request_email_enqueue_failed", error);
  }
}

export async function enqueueCommunityAccessGrantedEmailInternal(params: {
  ctx: any;
  userId: any;
  communityId: any;
  grantMarker: string;
  nowMs: number;
}) {
  try {
    const community = await params.ctx.db.get(params.communityId);
    if (!community) {
      return { ok: false, skipped: true, reason: "community_not_found" };
    }
    const communityName =
      String(community.name ?? community.slug ?? "").trim() || "your community";
    const communitySlug = String(community.slug ?? "").trim();
    const actionPath =
      buildCommunityTabPath(communitySlug || null, "agent") || "/discover";
    return await params.ctx.runMutation(
      (internal as any).email.enqueueEmailJobInternal,
      {
        kind: "community_access_granted",
        recipientUserId: params.userId,
        templateKey: "community_access_granted",
        payload: {
          communityName,
          actionUrl: buildAppUrl(actionPath),
        },
        dedupeKey: `community_access_granted:${String(params.communityId)}:${String(params.userId)}:${params.grantMarker}`,
        nowMs: params.nowMs,
      },
    );
  } catch (error) {
    console.error("community_access_granted_email_enqueue_failed", error);
    return { ok: false, skipped: true, reason: "email_enqueue_failed" };
  }
}

export async function enqueueCommunityBillingIssueEmailInternal(params: {
  ctx: any;
  userId: any;
  communityId: any;
  issueMarker: string;
  nowMs: number;
  // A paid pod: its own name in the email, and its own dedupe key.
  podName?: string;
}) {
  try {
    const community = await params.ctx.db.get(params.communityId);
    if (!community) {
      return { ok: false, skipped: true, reason: "community_not_found" };
    }
    const communityName =
      String(community.name ?? community.slug ?? "").trim() || "your community";
    return await params.ctx.runMutation(
      (internal as any).email.enqueueEmailJobInternal,
      {
        kind: "billing_issue",
        recipientUserId: params.userId,
        templateKey: "billing_issue",
        payload: {
          communityName: params.podName ? `${params.podName} in ${communityName}` : communityName,
          actionUrl: buildAppUrl(MEMBER_BILLING_PATH),
        },
        dedupeKey: `${params.podName ? "pod" : "community"}_billing_issue:${String(params.communityId)}:${String(params.userId)}:${params.issueMarker}`,
        nowMs: params.nowMs,
      },
    );
  } catch (error) {
    console.error("community_billing_issue_email_enqueue_failed", error);
    return { ok: false, skipped: true, reason: "email_enqueue_failed" };
  }
}

