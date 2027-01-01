import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval(
  "process pending email outbox",
  { minutes: 5 },
  (internal as any).email.processPendingEmailOutboxInternal,
  {
    limit: 25,
  },
);

crons.interval(
  "recover distribution attribution deliveries",
  { minutes: 15 },
  (internal as any).distributionAttribution.recoverDueDeliveriesInternal,
  { limit: 25 },
);

crons.interval(
  "recover archived community billing cleanup",
  { minutes: 15 },
  (internal as any).communityColdArchive
    .scheduleDueCommunityArchiveBillingJobsInternal,
  { limit: 3 },
);

crons.interval(
  "enqueue 24h event reminder emails",
  { minutes: 15 },
  (internal as any).eventReminders.enqueueEventReminderEmailsInternal,
  // Every member, in batches; the job's own event limit (logged if hit).
  { lookaheadMs: 20 * 60 * 1000 },
);

// Chief of Staff Call Memory: gently nudges the host in their private Guide
// chat right after a scheduled community or pod call wraps up.
crons.interval(
  "nudge hosts after ended calls",
  { minutes: 15 },
  (internal as any).communityCallMemory.nudgeHostsAfterEndedCallsInternal,
  {},
);

// Paid pods (docs/specs/pods-v0.md): stop billing anyone who can no longer
// reach their pod (left the community, taken off the pod, or the pod closed).
crons.interval(
  "stop billing for unreachable pods",
  { minutes: 60 },
  (internal as any).communityPodPayments.sweepUnreachablePodPaymentsInternal,
  {},
);

// Mention email pings: mentions still "pending" after the in-app grace window
// get one email each, preference-gated and deduped per mention.
crons.interval(
  "process pending mention emails",
  { minutes: 15 },
  (internal as any).communityMentionEmails.processPendingMentionEmailsInternal,
  {},
);


// The founder's daily brief: due when the founder's local hour arrives.
crons.interval("send due founder briefs", { minutes: 15 },
  (internal as any).communityFounderBrief.processDueFounderBriefsInternal, {});
// Proactive Member Coach: hourly bounded scan for quiet newcomers, stalled
// course learners, and quiet members (draft mode by default, auto per reason).
crons.interval("process due member coach scans", { minutes: 60 },
  (internal as any).communityMemberCoach.processDueMemberCoachScansInternal, {});
// Zero-AI weekly community digest emails: keeps quiet and Cold handed-off
// members in the loop with recent posts and lessons at $0 AI spend.
crons.interval("process due weekly community digests", { minutes: 60 },
  (internal as any).communityWeeklyDigestWorker.processDueCommunityWeeklyDigestsInternal, { includeEnrollmentScan: false });
crons.interval("backfill weekly community digest schedules", { hours: 24 },
  (internal as any).communityWeeklyDigestWorker.processDueCommunityWeeklyDigestsInternal, { enrollOnly: true, includeEnrollmentScan: true });
// The guide's memory reviews schedule themselves per community; this only
// re-schedules one whose job was lost (convex/agentWork.ts).
crons.interval("repair lost memory reviews", { hours: 24 },
  (internal as any).agentWork.repairAgentWorkScheduleInternal, {});
// Backfill legacy communities into the per-community member search index
// independently of member administration actions (maintained transactionally on writes).
crons.interval("backfill community member search index", { hours: 24 },
  (internal as any).communityMemberSearch.sweepUnindexedCommunityMemberSearchInternal, {});
// Backfill pre-existing courses into the per-student course progress projection.
crons.interval("backfill course progress projections", { hours: 24 },
  (internal as any).communityLessonProgress.sweepUnindexedCourseProgressInternal, {});
// Refresh stale pre-computed member view counts via indexed sweep; auto-seed large communities daily.
crons.interval("refresh community member view counts", { minutes: 15 },
  (internal as any).communityMemberRecords.sweepStaleMemberViewCountsInternal, { includeAutoSeed: false });
crons.interval("seed large community member view counts", { hours: 24 },
  (internal as any).communityMemberRecords.sweepStaleMemberViewCountsInternal, { autoSeedOnly: true });
// Refresh stale community billing summaries via indexed sweep; backfill unindexed rollups daily.
crons.interval("refresh community analytics rollups", { minutes: 15 },
  (internal as any).communityAnalyticsRollups.sweepCommunityAnalyticsRollupsInternal, { includeBackfill: false });
crons.interval("backfill community analytics rollups", { hours: 24 },
  (internal as any).communityAnalyticsRollups.sweepCommunityAnalyticsRollupsInternal, { backfillOnly: true });
// Refresh pre-computed Discover activity stats for published communities in paginated batches.
crons.interval("refresh discover activity stats", { minutes: 60 },
  (internal as any).communityAnalyticsRollups.refreshDiscoverActivityStatsBatchInternal, {});
// Prune expired Sign in with Polynet one-time OAuth authorization codes.
crons.interval("prune expired connected app auth codes", { hours: 24 },
  (internal as any).connectedApps.pruneExpiredConnectedAppAuthCodesInternal, {});
crons.interval("expire delegated Guide turns and credentials", { minutes: 1 },
  internal.connectedAppMemberGuide.sweepGuideTurnsInternal, {});
crons.interval("purge expired connected app call handoffs", { minutes: 5 },
  internal.communityCallRooms.purgeExpiredConnectedAppCallHandoffsInternal, {});
crons.interval("purge expired connected app member sessions", { hours: 1 },
  internal.connectedApps.purgeExpiredConnectedAppMemberSessionsInternal, {});
crons.interval("purge ended Mac Inbox sign-ins", { hours: 1 },
  internal.macInbox.purgeEndedMacInboxInternal, {});
crons.interval("purge expired community changes", { hours: 1 },
  (internal as any).communityChanges.purgeExpiredCommunityChangesInternal, {});
// Emit deduplicated member retention (30d/90d), activation, and Chief of Staff save
// outcomes to connected apps that configured a webhook.
crons.interval("emit connected app member retention and save outcomes", { hours: 6 },
  (internal as any).connectedAppOutcomes.sweepConnectedAppMemberOutcomesInternal, {});
crons.interval("reconcile external purchases", { minutes: 5 }, internal.externalBilling.due, {});
export default crons;
