// Home (design system v1): the guide briefs you, then the few things that
// need you, then the box to ask it anything. One column and nothing else.
//
// - The brief: what's happening here, in one to three sentences the guide
//   wrote (shared/communityBriefs.ts). Without a guide, or before it has
//   written one, a plain sentence of facts stands in.
// - The list (KitNeedsYou): first, for everyone, the tags of you nobody has
//   seen yet (shared/communityHomeTags.ts), live; then for a host, people
//   asking to join and what was noticed; for a member, what is for them. The
//   three most important show and the rest stack. Only what came forward on its own is here; work done
//   through an agent is approved where the agent is being worked with.
// - What the guide suggests (KitGuideSuggests), for a host with a guide: a
//   reply it drafted to a question nobody answered. It is kept apart from the
//   list above: that is what the host must decide, this is an offer.
// - The right column (KitHomeRail) keeps what is glanceable: the next event,
//   what the community knows, who is here.
//
// A member sees only what any member can already see
// (convex/communityFounderBrief.ts, convex/communityHomeMoments.ts).
import { Suspense, lazy, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { takeHomeDraftHandle } from "../../../../shared/routeDetails";
import { createPortal } from "react-dom";
import { KitHomeRail } from "../v1/KitHomeRail";
import { BriefText, usePlaceBriefRead } from "../v1/KitBrief";
import { dismissOwnerMoment, fetchOwnerNoticed } from "../../../../shared/cloudCommunityOwnerMomentsGateway";
import type { OwnerNoticed } from "../../../../shared/communityOwnerMoments";
import { fetchMemberHomeSteps } from "../../../../shared/cloudCommunityHomeMomentsGateway";
import {
  completeMemberConciergeOnboarding,
  dismissMemberOnboardingArrival,
  fetchMemberOnboardingArrival,
  sendMemberOnboardingChatTurn,
  skipMemberConciergeOnboarding,
  toggleMemberOnboardingStep,
} from "../../../../shared/cloudCommunityOnboardingGateway";
import type {
  CommunityOnboardingArrival,
  OnboardingChatMessage,
  OnboardingFactDraft,
  OnboardingPersistedPlanStep,
} from "../../../../shared/communityOnboarding";
import { KitConciergeOnboardingModal } from "../v1/KitConciergeOnboardingModal";
import {
  KitOnboardingActivePlan,
  KitOnboardingSkippedPrompt,
  KitOnboardingWelcome,
} from "../v1/KitOnboardingWelcome";
import { formatMomentWhen, type MemberNextStep } from "../../../../shared/communityHomeMoments";
import { briefAge } from "../../../../shared/communityBriefs";
import type { CommunityPresenceSummary } from "../../../../shared/communityTypes";
import {
  getCloudCommunityHomeSnapshot,
  type CloudCommunityHomeSnapshot,
} from "../../../../shared/cloudCommunityAdminGateway";
import { NeedsYou, homeThingsCount, type HomeThing, type NeedsYouJoinReview } from "../v1/KitNeedsYou";
const GuideSuggests = lazy(() =>
  import("../v1/KitGuideSuggests").then((m) => ({ default: m.GuideSuggests })),
);
import { fetchReplyDrafts, postReplyDraft, skipReplyDraft } from "../../../../shared/cloudCommunityReplyDraftsGateway";
import type { ReplyDraftView } from "../../../../shared/communityReplyDrafts";
import {
  dismissCloudEndedCallPrompt,
  listCloudCallMemoryHomeInbox,
  postCloudEventCallRecap,
  skipCloudEventCallRecap,
} from "../../../../shared/cloudCommunityCallMemoryGateway";
import type {
  CloudCallRecapDraftView,
  CloudEndedCallPrompt,
} from "../../../../shared/communityCallMemory";
import {
  fetchMemberCoachDrafts,
  sendMemberCoachDraft,
  skipMemberCoachDraft,
} from "../../../../shared/cloudCommunityMemberCoachGateway";
import type { MemberCoachDraftView } from "../../../../shared/communityMemberCoachTypes";
import {
  approveCloudJourneyStageAdvance,
  dismissCloudJourneyStageAdvance,
  listCloudJourneyStageAdvanceProposals,
  type CloudJourneyStageAdvanceProposal,
} from "../../../../shared/cloudCommunityMemberJourneyGateway";
import { Eyebrow, Hello, HomeBody, KitApp, Rail, Talk, TextLink, cx, useMinWidth } from "../v1/kit";
import type { HomeTags } from "../../../../shared/communityHomeTags";
import { useLiveQuery } from "../../../../shared/liveQuery";
import { resolveAuthSubject, type AuthSessionLike } from "../../../../shared/authSession";
import { PanelBlockSkeleton } from "./WebLoadingSkeleton";

export type WebCommunityHomeSectionProps = {
  communityId: string;
  communityName: string;
  firstName: string;
  audience: "host" | "member";
  session: unknown;
  ensureSession: (session: any) => Promise<any | null>;
  onOpenJoinRequests: () => void;
  // The Members page itself (the people who have joined), not the requests.
  onOpenMembers?: () => void;
  onOpenChannelByName: (channelName: string) => void;
  onOpenEvents: () => void;
  onOpenKnowledge?: (moduleId?: string) => void;
  // A tag line opens its message (the thread, in its channel or pod); the
  // "and N more" line opens the next one's room (rootId null).
  onOpenTag?: (channelSlug: string, rootId: string | null) => void;
  // Changes each time Home is opened, so the facts are read again.
  refreshKey?: number;
  // Home stays mounted, hidden, while you are on another page. Its facts are
  // read only while it is the page you are on; refreshKey changes when it
  // opens, so they are read then.
  open?: boolean;
  // Where the right-hand column goes on wide windows (the page's own rail).
  // The rail stays open, narrowing with the window, and hides only below 1024px.
  asideContainer?: HTMLElement | null;
  now?: Date;
  // The dock supplies the conversation and whether it is open.
  // `hasConversation`: the one thread has something to read, so a quiet Home
  // still offers a way back into it.
  kit?: {
    talking: boolean;
    talk: ReactNode;
    onTalkItOver: (options?: { fromBrief?: boolean }) => void;
    onAskPrompt?: (prompt: string) => void;
    hasConversation?: boolean;
  } | null;
  // Whether the community's agent is on (docs/specs/community-agent-gateway-v0.md).
  // Off: no brief. The member's own lesson progress is available on every tier.
  agentOn?: boolean;
  onTurnOnAgent?: () => void;
  // The people waiting to join, with approve and decline, so the host decides
  // on Home. Absent, the row shows the count and links to Members.
  joinReview?: NeedsYouJoinReview | null;
  // Who is here now.
  presence?: CommunityPresenceSummary | null;
};

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function greetingFor(date: Date): string {
  const hour = date.getHours();
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

// The plain sentence under the greeting when there is no brief: who joined,
// and for a host how many things need them.
export function homeSentenceFor(
  snapshot: CloudCommunityHomeSnapshot,
  audience: "host" | "member" = "host",
  needs = 0,
  // A member's tags not seen yet: a quiet day isn't quiet for them.
  tags = 0,
): string {
  const joined = snapshot.newMembers.count;
  const joinedPart = joined > 0 ? `${plural(joined, "person", "people")} joined since yesterday` : "";
  if (audience === "member") {
    const said = snapshot.activity.posts + snapshot.activity.replies;
    if (joinedPart && said > 0) return `${joinedPart}, and there ${said === 1 ? "is 1 new message" : `are ${said} new messages`}.`;
    if (joinedPart) return `${joinedPart}.`;
    if (said > 0) return `${plural(said, "new message", "new messages")} since yesterday.`;
    if (tags > 0) return tags === 1 ? "You have a new reply or mention." : `You have ${tags} new replies or mentions.`;
    return "It's quiet today.";
  }
  const needsPart = needs === 1 ? "1 thing needs you" : `${needs} things need you`;
  if (needs > 0 && joinedPart) return `${joinedPart}, and ${needsPart}.`;
  if (needs > 0) return `${needsPart} today.`;
  if (joinedPart) return `${joinedPart}. Nothing needs you today.`;
  return "Nothing needs you today.";
}

// "8:40 pm", as the mock's eyebrow has it.
export function homeClockFor(now: Date): string {
  return now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/\s+/g, " ").toLowerCase();
}

type HomeTargets = Pick<WebCommunityHomeSectionProps, "onOpenJoinRequests" | "onOpenMembers" | "onOpenChannelByName" | "onOpenEvents" | "onOpenKnowledge">;

function opener(target: OwnerNoticed["target"] | MemberNextStep["target"], actions: HomeTargets): () => void {
  return () => {
    if (target.kind === "channel") actions.onOpenChannelByName(target.name);
    else if (target.kind === "knowledge") actions.onOpenKnowledge?.("moduleId" in target ? target.moduleId : undefined);
    else if (target.kind === "events") actions.onOpenEvents();
    // People who have joined are on the Members page; only requests are in its drawer.
    else (actions.onOpenMembers ?? actions.onOpenJoinRequests)();
  };
}

// Any problem the guide has already prepared concrete drafts for shows once
// as those drafts, not also as a duplicate generic legacy reminder row.
// Aggregate newcomer/course-stall reminders stay visible unless the waiting
// drafts demonstrably cover the affected members and course.
export function noticedWithoutDrafted(
  noticed: OwnerNoticed[],
  drafts: Array<Pick<ReplyDraftView, "author" | "channel">>,
  coachDrafts: Array<Pick<MemberCoachDraftView, "reason" | "member_name" | "signal_summary">> = [],
): OwnerNoticed[] {
  const quietNewcomerDrafts = coachDrafts.filter((draft) => draft.reason === "quiet_newcomer");
  const quietNewcomerNames = new Set(
    quietNewcomerDrafts.map((draft) => draft.member_name.trim().toLowerCase()).filter(Boolean),
  );
  const courseStallDrafts = coachDrafts.filter((draft) => draft.reason === "course_stall");

  return noticed.filter((entry) => {
    if (
      entry.key === "questions_waiting" &&
      entry.target.kind === "channel" &&
      drafts.some(
        (draft) =>
          entry.target.kind === "channel" &&
          entry.target.name === draft.channel &&
          entry.title.startsWith(`${draft.author}'s question `),
      )
    ) {
      return false;
    }
    if (entry.key === "quiet_newcomers") {
      const moreMatch = entry.title.match(/^(.+), (.+) and (\d+) more joined and haven't said hello$/);
      if (moreMatch) {
        const expected = 2 + Number(moreMatch[3]);
        const namedCovered =
          quietNewcomerNames.has(moreMatch[1].trim().toLowerCase()) &&
          quietNewcomerNames.has(moreMatch[2].trim().toLowerCase());
        if (namedCovered && quietNewcomerDrafts.length >= expected) return false;
      } else {
        const pairMatch = entry.title.match(/^(.+) and (.+) joined and haven't said hello$/);
        if (pairMatch) {
          const namedCovered =
            quietNewcomerNames.has(pairMatch[1].trim().toLowerCase()) &&
            quietNewcomerNames.has(pairMatch[2].trim().toLowerCase());
          if (namedCovered && quietNewcomerDrafts.length >= 2) return false;
        }
      }
    }
    if (entry.key === "course_stall") {
      const stallMatch = entry.title.match(/^(\d+) members stopped after lesson \d+ of (.+)$/);
      if (stallMatch) {
        const expected = Number(stallMatch[1]);
        const courseName = stallMatch[2].trim();
        const coveredForCourse = courseStallDrafts.filter((draft) =>
          draft.signal_summary.startsWith(`Started ${courseName} (`),
        ).length;
        if (coveredForCourse >= expected) return false;
      }
    }
    return true;
  });
}

const NOTICED_ICON = { questions_waiting: "question", quiet_newcomers: "people", course_stall: "lesson" } as const;

// A host's rows from what was noticed. Without a guide, each says what a
// guide would do about it.
export function hostThingsFor(noticed: OwnerNoticed[], args: { agentOn: boolean; actions: HomeTargets; onNotNow: (key: string) => void }): HomeThing[] {
  return noticed.map((entry) => ({
    key: entry.key,
    icon: NOTICED_ICON[entry.key],
    title: entry.title,
    detail: args.agentOn ? entry.detail : `${entry.detail} With a guide, it ${entry.guide}.`,
    action: entry.action,
    onAction: opener(entry.target, args.actions),
    onNotNow: () => args.onNotNow(entry.key),
  }));
}

const STEP_ICON = { say_hello: "hello", continue_lesson: "lesson", next_event: "event" } as const;

// A member's rows: the first is the one to do now.
export function memberThingsFor(steps: MemberNextStep[], actions: HomeTargets): HomeThing[] {
  return steps.map((step, index) => ({
    key: step.kind,
    icon: STEP_ICON[step.kind],
    title: step.title,
    detail: [step.when ? formatMomentWhen(step.when) : "", step.detail].filter(Boolean).join(". "),
    action: step.action,
    strong: index === 0,
    onAction: opener(step.target, actions),
  }));
}

// The tag lines, the same for every role: each opens its message, and the
// last ("and N more") the next one's room. Nothing to decide, so no "Not now":
// opening the room is what clears them.
export function tagThingsFor(tags: HomeTags | null | undefined, onOpenTag?: (channelSlug: string, rootId: string | null) => void): HomeThing[] {
  if (!tags) return [];
  const rows: HomeThing[] = tags.lines.map((line) => ({
    key: line.key, icon: "tag", title: line.title, detail: line.detail, action: "Open",
    onAction: () => onOpenTag?.(line.channelSlug, line.rootId),
  }));
  if (tags.more) {
    const more = tags.more;
    rows.push({ key: "tag:more", icon: "tag", title: more.title, detail: more.detail, action: more.action, onAction: () => onOpenTag?.(more.channelSlug, null) });
  }
  return rows;
}

// How many tags are waiting, the stacked ones included.
export function homeTagsTotal(tags: HomeTags | null | undefined): number {
  return tags ? tags.lines.length + (tags.more?.count ?? 0) : 0;
}

// The way back into the conversation without typing: whenever there is one
// and the guide is on, whatever else needs you. Only once Home is drawn (or
// could not be), as its last line, so nothing moves under it.
export function offersConversation(args: { agentOn: boolean; talking: boolean; hasConversation: boolean; drawn: boolean }): boolean {
  return args.agentOn && !args.talking && args.hasConversation && args.drawn;
}

export function summarizeBatchStageMoveOutcome(args: {
  movedCount: number;
  staleCount: number;
  failedCount: number;
}): string | null {
  if (args.failedCount <= 0) return null;
  if (args.movedCount > 0) {
    return `Moved ${args.movedCount}, but ${args.failedCount} couldn't be updated. Try again.`;
  }
  if (args.staleCount > 0) {
    return `${args.staleCount} already up to date, but ${args.failedCount} couldn't be updated. Try again.`;
  }
  return "Couldn't move them right now. Try again.";
}

// The right-hand column ("The community today") lives beside Home on wide
// windows (>= 1024px) and stays collapsed below 1024px — never dropped under
// Home's main content.
export function showsDesktopHomeRail(args: { wide: boolean; hasAsideContainer: boolean }): boolean {
  return args.wide && args.hasAsideContainer;
}

export function WebCommunityHomeSection(props: WebCommunityHomeSectionProps) {
  const [snapshot, setSnapshot] = useState<CloudCommunityHomeSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  // What was noticed (a host) or what is for them (a member). null: not read yet.
  const [noticed, setNoticed] = useState<OwnerNoticed[] | null>(null);
  const [steps, setSteps] = useState<MemberNextStep[] | null>(null);
  const [onboardingArrival, setOnboardingArrival] = useState<CommunityOnboardingArrival | null>(null);
  const [onboardingSettled, setOnboardingSettled] = useState(false);
  const [conciergeReopened, setConciergeReopened] = useState(false);
  // What the guide drafted and offers to post/send (a host with a guide).
  const [drafts, setDrafts] = useState<ReplyDraftView[] | null>(null);
  const [coachDrafts, setCoachDrafts] = useState<MemberCoachDraftView[] | null>(null);
  // Opened from a member's profile ("Review on Home"): that member's check-in, open.
  const [draftHandle] = useState(() => takeHomeDraftHandle());
  const openCoachRow = useMemo(() => {
    if (!draftHandle || !coachDrafts) return null;
    const draft = coachDrafts.find((entry) => String(entry.member_handle ?? "").toLowerCase() === draftHandle);
    return draft ? `coach:${draft.id}` : null;
  }, [draftHandle, coachDrafts]);
  const [stageProposals, setStageProposals] = useState<CloudJourneyStageAdvanceProposal[] | null>(null);
  const [callRecapDrafts, setCallRecapDrafts] = useState<CloudCallRecapDraftView[] | null>(null);
  const [endedCalls, setEndedCalls] = useState<CloudEndedCallPrompt[] | null>(null);
  const [founderBriefOpen, setFounderBriefOpen] = useState(false);
  const loadedCommunityIdRef = useRef<string | null>(null);
  const isHost = props.audience === "host";
  const agentOn = props.agentOn !== false;
  const { brief, settled: briefSettled } = usePlaceBriefRead(props.session, props.communityId, null, agentOn);
  // The tags of you not seen yet, live while Home is the page you are on
  // (they come and go with the unread dots).
  const subject = props.session ? resolveAuthSubject(props.session as AuthSessionLike) : null;
  const tagsRead = useLiveQuery<HomeTags>(props.session, "communityAttention:listMyHomeTags",
    subject && props.open !== false ? { authSubject: subject, communityId: props.communityId } : null);
  // Coming back to Home draws the last answer at once, not a blank page.
  const lastTagsRef = useRef<{ communityId: string; tags: HomeTags } | null>(null);
  if (tagsRead.data) lastTagsRef.current = { communityId: props.communityId, tags: tagsRead.data };
  const liveTags = tagsRead.data ?? (lastTagsRef.current?.communityId === props.communityId ? lastTagsRef.current.tags : undefined);
  // While the pointer is over Home the lines hold still; a tag that arrives
  // then is drawn when it leaves, so nothing moves under it. A hold belongs to
  // one opening of Home.
  const [heldTags, setHeldTags] = useState<{ refreshKey: number | undefined; tags: HomeTags } | null>(null);
  const shownTags = heldTags && heldTags.refreshKey === props.refreshKey ? heldTags.tags : liveTags;
  // Tags are extra: if they can't be read, Home shows without them.
  const tagsSettled = liveTags !== undefined || Boolean(tagsRead.error) || !subject;

  useEffect(() => {
    if (props.open === false) return;
    let cancelled = false;
    // A new community starts blank; reopening the same one keeps what is shown
    // until the fresh facts arrive.
    if (loadedCommunityIdRef.current !== props.communityId) {
      loadedCommunityIdRef.current = props.communityId;
      setSnapshot(null);
      setNoticed(null);
      setSteps(null);
      setOnboardingArrival(null);
      setOnboardingSettled(false);
      setConciergeReopened(false);
      setDrafts(null);
      setCoachDrafts(null);
      setStageProposals(null);
      setCallRecapDrafts(null);
      setEndedCalls(null);
      setFounderBriefOpen(false);
    }
    setFailed(false);
    void (async () => {
      const session = await props.ensureSession(props.session).catch(() => null);
      if (!session || cancelled) { if (!cancelled) setFailed(true); return; }
      // The list is extra: if it can't be read, Home shows without it.
      const list = isHost
        ? fetchOwnerNoticed({ session, communityId: props.communityId }).then((rows) => { if (!cancelled) setNoticed(rows); })
          .catch(() => { if (!cancelled) setNoticed([]); })
        : fetchMemberHomeSteps({ session, communityId: props.communityId, courseOnly: !agentOn })
            .then((rows) => { if (!cancelled) setSteps(rows); })
            .catch(() => { if (!cancelled) setSteps([]); });
      const onboarding = isHost
        ? Promise.resolve().then(() => {
            if (!cancelled) {
              setOnboardingArrival(null);
              setOnboardingSettled(true);
            }
          })
        : fetchMemberOnboardingArrival({ session, communityId: props.communityId })
            .then((arrival) => {
              if (!cancelled) {
                setOnboardingArrival(arrival);
                setOnboardingSettled(true);
              }
            })
            .catch(() => {
              if (!cancelled) {
                setOnboardingArrival(null);
                setOnboardingSettled(true);
              }
            });
      // The guide's suggestions are extra too.
      const suggested = isHost && agentOn
        ? Promise.all([
            fetchReplyDrafts({ session, communityId: props.communityId })
              .then((rows) => { if (!cancelled) setDrafts(rows); })
              .catch(() => { if (!cancelled) setDrafts([]); }),
            fetchMemberCoachDrafts({ session, communityId: props.communityId })
              .then((rows) => { if (!cancelled) setCoachDrafts(rows); })
              .catch(() => { if (!cancelled) setCoachDrafts([]); }),
            listCloudJourneyStageAdvanceProposals({ session, communityId: props.communityId })
              .then((rows) => { if (!cancelled) setStageProposals(rows); })
              .catch(() => { if (!cancelled) setStageProposals([]); }),
            listCloudCallMemoryHomeInbox({ session, communityId: props.communityId })
              .then((inbox) => {
                if (!cancelled) {
                  setCallRecapDrafts(inbox.recap_drafts);
                  setEndedCalls(inbox.ended_calls);
                }
              })
              .catch(() => {
                if (!cancelled) {
                  setCallRecapDrafts([]);
                  setEndedCalls([]);
                }
              }),
          ])
        : Promise.resolve().then(() => {
            if (!cancelled) {
              setDrafts([]);
              setCoachDrafts([]);
              setStageProposals([]);
              setCallRecapDrafts([]);
              setEndedCalls([]);
            }
          });
      try {
        const loaded = await getCloudCommunityHomeSnapshot({ session, communityId: props.communityId, audience: props.audience });
        if (!cancelled) setSnapshot(loaded);
      } catch {
        if (!cancelled) setFailed(true);
      }
      await Promise.all([list, onboarding, suggested]);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.communityId, props.refreshKey, props.audience, agentOn]);

  const notNow = (key: string) => {
    setNoticed((current) => (current ?? []).filter((entry) => entry.key !== key));
    void (async () => {
      const session = await props.ensureSession(props.session).catch(() => null);
      // If it isn't saved it shows again next time; nothing is lost.
      if (session) await dismissOwnerMoment({ session, communityId: props.communityId, key }).catch(() => undefined);
    })();
  };

  const dismissOnboarding = () => {
    setConciergeReopened(false);
    setOnboardingArrival((current) =>
      current ? { ...current, show: false, mode: "none", status: current.status === "completed" ? "completed" : "dismissed" } : null,
    );
    void (async () => {
      const session = await props.ensureSession(props.session).catch(() => null);
      if (session) {
        await dismissMemberOnboardingArrival({
          session,
          communityId: props.communityId,
        }).catch(() => undefined);
      }
    })();
  };

  const skipConcierge = () => {
    setConciergeReopened(false);
    setOnboardingArrival((current) =>
      current
        ? {
            ...current,
            show: true,
            mode: "skipped_prompt",
            status: "skipped",
          }
        : null,
    );
    void (async () => {
      const session = await props.ensureSession(props.session).catch(() => null);
      if (session) {
        await skipMemberConciergeOnboarding({
          session,
          communityId: props.communityId,
        }).catch(() => undefined);
      }
    })();
  };

  const sendConciergeChatTurn = async (messages: OnboardingChatMessage[]) => {
    const session = await props.ensureSession(props.session);
    if (!session) throw new Error("not_signed_in");
    return await sendMemberOnboardingChatTurn({
      session,
      communityId: props.communityId,
      messages,
    });
  };

  const completeConcierge = async (payload: {
    facts: OnboardingFactDraft[];
    startingPlanSteps: OnboardingPersistedPlanStep[];
    postIntro: boolean;
    introPostText: string | null;
    closingReply: string | null;
    chatMessages: OnboardingChatMessage[];
  }) => {
    const session = await props.ensureSession(props.session);
    if (!session) throw new Error("not_signed_in");
    const result = await completeMemberConciergeOnboarding({
      session,
      communityId: props.communityId,
      facts: payload.facts.map((f) => ({ kind: f.kind, body: f.body })),
      startingPlanSteps: payload.startingPlanSteps,
      postIntro: payload.postIntro,
      introPostText: payload.introPostText,
      closingReply: payload.closingReply,
      chatMessages: payload.chatMessages,
    });
    setConciergeReopened(false);
    setOnboardingArrival((current) =>
      current
        ? {
            ...current,
            show: payload.startingPlanSteps.length > 0,
            mode: payload.startingPlanSteps.length > 0 ? "active_plan" : "none",
            status: "completed",
            intro_posted: current.intro_posted || result.intro_posted,
            starting_plan_steps: payload.startingPlanSteps,
          }
        : null,
    );
  };

  const toggleOnboardingStep = (stepKey: string, completed: boolean) => {
    const nowMs = Date.now();
    setOnboardingArrival((current) =>
      current
        ? {
            ...current,
            starting_plan_steps: current.starting_plan_steps.map((step) =>
              step.key === stepKey
                ? { ...step, completed_at: completed ? nowMs : null }
                : step,
            ),
          }
        : null,
    );
    void (async () => {
      const session = await props.ensureSession(props.session).catch(() => null);
      if (session) {
        await toggleMemberOnboardingStep({
          session,
          communityId: props.communityId,
          stepKey,
          completed,
        }).catch(() => undefined);
      }
    })();
  };

  const postDraft = async (id: string, text?: string): Promise<string | null> => {
    try {
      const session = await props.ensureSession(props.session);
      if (!session) return "You're signed out. Sign in and try again.";
      await postReplyDraft({ session, communityId: props.communityId, draftId: id, ...(text !== undefined ? { text } : {}) });
      // Answered: its question is no longer waiting either.
      const posted = (drafts ?? []).filter((draft) => draft.id === id);
      setNoticed((current) => noticedWithoutDrafted(current ?? [], posted));
      setDrafts((current) => (current ?? []).filter((draft) => draft.id !== id));
      return null;
    } catch (error) {
      const raw = error instanceof Error ? error.message : "";
      if (raw.includes("no_longer_needed")) {
        setDrafts((current) => (current ?? []).filter((draft) => draft.id !== id));
        return null;
      }
      return raw.includes("too_long") ? "That's too long to post. Shorten it and try again." : "That didn't post. Try again.";
    }
  };
  const skipDraft = (id: string) => {
    setDrafts((current) => (current ?? []).filter((draft) => draft.id !== id));
    void (async () => {
      const session = await props.ensureSession(props.session).catch(() => null);
      // If it isn't saved it shows again next time; nothing is lost.
      if (session) await skipReplyDraft({ session, communityId: props.communityId, draftId: id }).catch(() => undefined);
    })();
  };

  const sendCoach = async (id: string, text?: string): Promise<string | null> => {
    try {
      const session = await props.ensureSession(props.session);
      if (!session) return "You're signed out. Sign in and try again.";
      await sendMemberCoachDraft({ session, communityId: props.communityId, draftId: id, ...(text !== undefined ? { text } : {}) });
      setCoachDrafts((current) => (current ?? []).filter((draft) => draft.id !== id));
      return null;
    } catch (error) {
      const raw = error instanceof Error ? error.message : "";
      if (raw.includes("no_longer_needed")) {
        setCoachDrafts((current) => (current ?? []).filter((draft) => draft.id !== id));
        return null;
      }
      if (raw.includes("active_conversation")) {
        return "They're chatting with the guide right now — try again later.";
      }
      if (raw.includes("cap_reached")) {
        return "They've already received a recent check-in. Try again later.";
      }
      return raw.includes("too_long") ? "That's too long to send. Shorten it and try again." : "That didn't send. Try again.";
    }
  };
  const skipCoach = (id: string) => {
    setCoachDrafts((current) => (current ?? []).filter((draft) => draft.id !== id));
    void (async () => {
      const session = await props.ensureSession(props.session).catch(() => null);
      if (session) await skipMemberCoachDraft({ session, communityId: props.communityId, draftId: id }).catch(() => undefined);
    })();
  };

  const approveStageProposal = async (proposal: CloudJourneyStageAdvanceProposal): Promise<string | null> => {
    try {
      const session = await props.ensureSession(props.session);
      if (!session) return "You're signed out. Sign in and try again.";
      await approveCloudJourneyStageAdvance({
        session,
        communityId: props.communityId,
        membershipId: proposal.membership_id,
        expectedFromStageKey: proposal.from_stage_key,
        targetStageKey: proposal.to_stage_key,
      });
      setStageProposals((current) =>
        (current ?? []).filter((item) => item.membership_id !== proposal.membership_id),
      );
      return null;
    } catch {
      return "Couldn't move them right now. Try again.";
    }
  };
  const approveAllStageProposals = async (proposals: CloudJourneyStageAdvanceProposal[]): Promise<string | null> => {
    const session = await props.ensureSession(props.session).catch(() => null);
    if (!session) return "You're signed out. Sign in and try again.";
    const resolvedIds = new Set<string>();
    let movedCount = 0;
    let staleCount = 0;
    let failedCount = 0;
    const CHUNK = 5;
    for (let start = 0; start < proposals.length; start += CHUNK) {
      const chunk = proposals.slice(start, start + CHUNK);
      await Promise.all(
        chunk.map(async (proposal) => {
          try {
            const result = await approveCloudJourneyStageAdvance({
              session,
              communityId: props.communityId,
              membershipId: proposal.membership_id,
              expectedFromStageKey: proposal.from_stage_key,
              targetStageKey: proposal.to_stage_key,
            });
            resolvedIds.add(proposal.membership_id);
            if (result?.status === "moved") movedCount += 1;
            else staleCount += 1;
          } catch {
            failedCount += 1;
          }
        }),
      );
    }
    if (resolvedIds.size > 0) {
      setStageProposals((current) =>
        (current ?? []).filter((item) => !resolvedIds.has(item.membership_id)),
      );
    }
    return summarizeBatchStageMoveOutcome({ movedCount, staleCount, failedCount });
  };
  const dismissStageProposal = (proposal: CloudJourneyStageAdvanceProposal) => {
    setStageProposals((current) =>
      (current ?? []).filter((item) => item.membership_id !== proposal.membership_id),
    );
    void (async () => {
      const session = await props.ensureSession(props.session).catch(() => null);
      if (session) {
        await dismissCloudJourneyStageAdvance({
          session,
          communityId: props.communityId,
          membershipId: proposal.membership_id,
          expectedFromStageKey: proposal.from_stage_key,
        }).catch(() => undefined);
      }
    })();
  };

  const refreshCallInbox = () => {
    void (async () => {
      const session = await props.ensureSession(props.session).catch(() => null);
      if (!session) return;
      const inbox = await listCloudCallMemoryHomeInbox({
        session,
        communityId: props.communityId,
      }).catch(() => null);
      if (inbox) {
        setCallRecapDrafts(inbox.recap_drafts);
        setEndedCalls(inbox.ended_calls);
      }
    })();
  };

  const postCallRecap = async (draft: CloudCallRecapDraftView, text?: string): Promise<string | null> => {
    try {
      const session = await props.ensureSession(props.session);
      if (!session) return "You're signed out. Sign in and try again.";
      await postCloudEventCallRecap({
        session,
        communityId: props.communityId,
        eventId: draft.event_id,
        occurrenceStartsAt: draft.occurrence_starts_at,
        ...(text !== undefined ? { text } : {}),
      });
      setCallRecapDrafts((current) => (current ?? []).filter((item) => item.id !== draft.id));
      return null;
    } catch (error) {
      const raw = error instanceof Error ? error.message : "";
      if (raw.includes("everybody")) return "Remove @everybody before posting the recap.";
      if (raw.includes("too_long")) return "That's too long to post. Shorten it and try again.";
      return "Couldn't post the recap right now. Try again.";
    }
  };

  const skipCallRecap = (draft: CloudCallRecapDraftView) => {
    setCallRecapDrafts((current) => (current ?? []).filter((item) => item.id !== draft.id));
    void (async () => {
      const session = await props.ensureSession(props.session).catch(() => null);
      if (session) {
        await skipCloudEventCallRecap({
          session,
          communityId: props.communityId,
          eventId: draft.event_id,
          occurrenceStartsAt: draft.occurrence_starts_at,
        }).catch(() => undefined);
      }
    })();
  };

  const dismissEndedCall = (call: CloudEndedCallPrompt) => {
    setEndedCalls((current) =>
      (current ?? []).filter(
        (item) =>
          !(item.event_id === call.event_id && item.occurrence_starts_at === call.occurrence_starts_at),
      ),
    );
    void (async () => {
      const session = await props.ensureSession(props.session).catch(() => null);
      if (session) {
        await dismissCloudEndedCallPrompt({
          session,
          communityId: props.communityId,
          eventId: call.event_id,
          occurrenceStartsAt: call.occurrence_starts_at,
        }).catch(() => undefined);
      }
    })();
  };

  const wide = useMinWidth(1024);
  if (!props.kit) return null;
  const kit = props.kit;
  const now = props.now ?? new Date();
  const greeting = `${greetingFor(now)}, ${props.firstName}.`;

  // Trust live join-review state (including 0 right after approving the last
  // request) only once live loading has succeeded. While loading or on fetch
  // failure, fall back to the server snapshot count so genuine pending requests
  // are never hidden.
  const hasLoadedJoinReview = isHost && props.joinReview != null && props.joinReview.loaded !== false;
  const joinReview = hasLoadedJoinReview && props.joinReview!.requests.length > 0 ? props.joinReview! : null;
  const joinCount = !isHost ? 0 : hasLoadedJoinReview ? props.joinReview!.requests.length : snapshot?.joinRequestsPending ?? 0;
  // On Chief of Staff communities, proactive check-ins, reply drafts, and the
  // Morning Brief replace the legacy generic "noticed" reminders so Home stays
  // quiet and never duplicates signals. Free & Guide keep noticed reminders.
  const effectiveNoticed = snapshot?.proactiveAgentActive
    ? []
    : noticedWithoutDrafted(noticed ?? [], drafts ?? [], coachDrafts ?? []);
  const onboardingMode = !isHost && onboardingArrival?.show ? onboardingArrival.mode : "none";
  const showOnboardingCard = onboardingMode === "inline_welcome" || onboardingMode === "active_plan";
  const showConciergeModal =
    !isHost &&
    Boolean(onboardingArrival) &&
    (onboardingMode === "concierge_popup" || conciergeReopened);
  const things = isHost
    ? hostThingsFor(effectiveNoticed, { agentOn, actions: props, onNotNow: notNow })
    : showOnboardingCard
      ? []
      : memberThingsFor((steps ?? []).filter(step => {
          if (!agentOn) return step.kind === "continue_lesson";
          return step.kind !== "say_hello" || (onboardingArrival?.status !== "dismissed" && !onboardingArrival?.intro_posted);
        }), props);
  const tagThings = tagThingsFor(shownTags, (channelSlug, rootId) => {
    setHeldTags(null);
    props.onOpenTag?.(channelSlug, rootId);
  });
  const suggestionsCount = isHost && agentOn
    ? (drafts?.length ?? 0) +
      ((coachDrafts?.length ?? 0) > 0 ? 1 : 0) +
      ((stageProposals?.length ?? 0) > 0 ? 1 : 0) +
      (callRecapDrafts?.length ?? 0) +
      (endedCalls?.length ?? 0)
    : 0;
  const needs = homeThingsCount({ joinRequests: joinCount, things: things.length + tagThings.length + suggestionsCount });
  // The page draws as one piece once its parts have answered, so the list is
  // never drawn and then pushed down by the brief (docs/specs/web-architecture
  // -end-state.md: nothing moves after it is drawn).
  const ready = Boolean(snapshot) && briefSettled && tagsSettled && (isHost ? noticed !== null && drafts !== null && coachDrafts !== null && stageProposals !== null && callRecapDrafts !== null && endedCalls !== null : steps !== null && onboardingSettled);

  const showDesktopRail = showsDesktopHomeRail({ wide, hasAsideContainer: Boolean(props.asideContainer) });
  const panel = showDesktopRail ? (snapshot ? (
    <KitHomeRail session={props.session} communityId={props.communityId} snapshot={snapshot}
      presence={props.presence} now={now.getTime()} onOpenEvents={props.onOpenEvents}
      onOpenKnowledge={props.onOpenKnowledge} />
  ) : !failed ? (
    <PanelBlockSkeleton label={null} rows={2} compact />
  ) : null) : null;
  const rail = showDesktopRail && panel ? (
    <KitApp view="home" host={isHost} part="rail">
      <Rail index={0} label="The community today">{panel}</Rail>
    </KitApp>
  ) : null;
  const founderBrief = isHost && agentOn ? snapshot?.founderBrief ?? null : null;
  const founderBriefItems = founderBrief
    ? founderBrief.sections.flatMap((section) => section.items)
    : [];
  const founderBriefCanExpand = Boolean(
    founderBrief && (founderBriefItems.length > 3 || founderBrief.sections.length > 1),
  );
  const founderAge = founderBrief?.sentAt ? briefAge(founderBrief.sentAt, now.getTime()) : "";
  const age = brief ? briefAge(brief.updated_at, now.getTime()) : "";
  const hasAnyBrief = Boolean(founderBrief || brief);
  return (
    <>
      <HomeBody
        onPointerEnter={() => { if (liveTags) setHeldTags({ refreshKey: props.refreshKey, tags: liveTags }); }}
        onPointerLeave={() => setHeldTags(null)}>
        <Eyebrow community={props.communityName} time={homeClockFor(now)} plain={!agentOn} />
        <Hello greeting={greeting} line={!ready ? (failed ? "" : " ") : (hasAnyBrief || showOnboardingCard) ? "" : homeSentenceFor(snapshot!, props.audience, needs, homeTagsTotal(shownTags))} />
        {!ready && !failed ? <PanelBlockSkeleton label="Loading home…" rows={2} compact /> : null}
        {ready && onboardingMode === "inline_welcome" && !kit.talking && onboardingArrival ? (
          <KitOnboardingWelcome
            arrival={{ ...onboardingArrival, active_member_count: props.presence?.member_count ?? onboardingArrival.active_member_count }}
            onOpenChannelByName={props.onOpenChannelByName}
            onOpenKnowledge={props.onOpenKnowledge}
            onOpenEvents={props.onOpenEvents}
            onAskPrompt={(prompt) => {
              if (kit.onAskPrompt) kit.onAskPrompt(prompt);
              else kit.onTalkItOver();
            }}
            onDismiss={dismissOnboarding}
          />
        ) : null}
        {ready && onboardingMode === "skipped_prompt" && !kit.talking ? (
          <KitOnboardingSkippedPrompt
            returning={Boolean(onboardingArrival?.is_returning_member)}
            onStart={() => setConciergeReopened(true)}
            onDismiss={dismissOnboarding}
          />
        ) : null}
        {ready && onboardingMode === "active_plan" && !kit.talking && onboardingArrival ? (
          <KitOnboardingActivePlan
            steps={onboardingArrival.starting_plan_steps}
            onToggleStep={toggleOnboardingStep}
            onOpenChannelByName={props.onOpenChannelByName}
            onOpenKnowledge={props.onOpenKnowledge}
            onOpenEvents={props.onOpenEvents}
            onDismiss={dismissOnboarding}
          />
        ) : null}
        {ready && showConciergeModal && !kit.talking && onboardingArrival ? (
          <KitConciergeOnboardingModal
            arrival={onboardingArrival}
            onSendChatTurn={sendConciergeChatTurn}
            onComplete={completeConcierge}
            onSkip={skipConcierge}
          />
        ) : null}
        {ready && founderBrief ? (
          <div className={cx("hbrief", "hbrief-founder")}>
            <p className={cx("hbrief-head")}>{founderBrief.headline}</p>
            {founderBriefOpen ? (
              <div className={cx("hbrief-sections")}>
                {founderBrief.sections.map((section) => (
                  <div key={section.title} className={cx("hbrief-sec")}>
                    <h4>{section.title}</h4>
                    <ul>
                      {section.items.map((item, idx) => (
                        <li key={`${section.title}:${idx}`}>{item}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ) : (
              <ul className={cx("hbrief-list")}>
                {founderBriefItems.slice(0, 3).map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            )}
            {founderBrief.nextStep ? (
              <p className={cx("hbrief-next")}><strong>Next:</strong> {founderBrief.nextStep}</p>
            ) : null}
            <div className={cx("hline")} style={{ marginTop: 14 }} />
            <div className={cx("hbrief-foot")}>
              <em>Morning brief{founderAge ? ` · ${founderAge}` : ""}</em>
              <div className={cx("hbrief-actions")}>
                {founderBriefCanExpand ? (
                  <button type="button" aria-expanded={founderBriefOpen} onClick={() => setFounderBriefOpen((open) => !open)}>
                    {founderBriefOpen ? "Show less" : "Full brief"}
                  </button>
                ) : null}
                <button type="button" onClick={() => kit.onTalkItOver({ fromBrief: true })}>Talk it over</button>
              </div>
            </div>
          </div>
        ) : ready && brief ? (
          <div className={cx("hbrief")}>
            <p><BriefText summary={brief.summary} /></p>
            {age || brief.channels.length ? (
              <span>
                {age ? <em>Written {age}</em> : null}
                {brief.channels.map((channel) => (
                  <button key={channel.slug} type="button" title={`Open #${channel.name}`} onClick={() => props.onOpenChannelByName(channel.name)}>#{channel.name}</button>
                ))}
              </span>
            ) : null}
          </div>
        ) : null}
        {ready && hasAnyBrief && isHost && needs === 0 ? <p className={cx("hnone")}>Nothing needs you today.</p> : null}
        {ready && isHost && agentOn ? (
          <Suspense fallback={null}>
            <GuideSuggests
              label="Needs you"
              tags={tagThings}
              join={joinReview}
              joinCount={joinCount}
              onShowAllJoinRequests={props.onOpenJoinRequests}
              things={things}
              drafts={drafts ?? []}
              onPost={postDraft}
              onSkip={skipDraft}
              coachDrafts={coachDrafts ?? []}
              onSendCoach={sendCoach}
              onSkipCoach={skipCoach}
              stageProposals={stageProposals ?? []}
              onApproveStageProposal={approveStageProposal}
              onApproveAllStageProposals={approveAllStageProposals}
              onDismissStageProposal={dismissStageProposal}
              callRecapDrafts={callRecapDrafts ?? []}
              onPostCallRecap={postCallRecap}
              onSkipCallRecap={skipCallRecap}
              endedCalls={endedCalls ?? []}
              onDismissEndedCall={dismissEndedCall}
              onCallMemorySaved={refreshCallInbox}
              communityId={props.communityId}
              session={props.session}
              ensureSession={props.ensureSession}
              openRow={openCoachRow}
            />
          </Suspense>
        ) : ready ? (
          <NeedsYou label={isHost ? "Needs you" : "For you"} join={joinReview} joinCount={joinCount}
            onShowAllJoinRequests={props.onOpenJoinRequests} things={things} tags={tagThings} />
        ) : null}
        {ready && isHost && !agentOn && things.length > 0 && props.onTurnOnAgent ? (
          <TextLink style={{ marginTop: 14 }} onClick={props.onTurnOnAgent}>Turn on your guide</TextLink>
        ) : null}
        {offersConversation({ agentOn, talking: kit.talking, hasConversation: Boolean(kit.hasConversation), drawn: ready || failed }) ? (
          <TextLink style={{ marginTop: 20 }} onClick={kit.onTalkItOver}>Continue your conversation</TextLink>
        ) : null}
        {kit.talking && !agentOn ? (
          <Talk><p role="status">Guide is off for {props.communityName}. Go back to Home to see what’s happening in the community.</p></Talk>
        ) : kit.talk}
      </HomeBody>
      {props.asideContainer && rail ? createPortal(rail, props.asideContainer) : null}
    </>
  );
}
