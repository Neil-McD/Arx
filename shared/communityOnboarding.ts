// Per-community onboarding pure contract & deterministic builders
// (docs/specs/community-onboarding-v1.md).
//
// Zero database or model calls: the server gathers only what the requesting
// viewer may already see, and this module builds the calm Day-0 arrival card
// for Free, Guide, and Chief of Staff communities.

export type OnboardingTier = "free" | "guide" | "chief_of_staff";

export type MemberOnboardingStatus =
  | "not_started"
  | "completed"
  | "skipped"
  | "dismissed";

export type OnboardingStartingPointTarget =
  | { kind: "channel"; name: string }
  | { kind: "knowledge" }
  | { kind: "events" }
  | { kind: "app"; url: string; name: string };

export type OnboardingStartingPoint = {
  key: string;
  kind: "course" | "channel" | "event" | "app";
  title: string;
  detail: string;
  target: OnboardingStartingPointTarget;
  // ISO timestamp formatted in the reader's local timezone by the UI.
  when?: string;
};

export type OnboardingStarterPrompt = {
  label: string;
  prompt: string;
};

export type OnboardingQuestionConfig = {
  key: string;
  kind: "goal" | "situation" | "interest" | "skill" | "preference";
  prompt: string;
  chips: string[];
  optional?: boolean;
};

export type CommunityOnboardingArrival = {
  show: boolean;
  is_preview: boolean;
  tier: OnboardingTier;
  agent_on: boolean;
  status: MemberOnboardingStatus;
  activation_sequence: number;
  community_name: string;
  founder_name: string | null;
  founder_avatar_url: string | null;
  active_member_count: number;
  welcome_headline: string;
  welcome_body: string;
  using_default_welcome: boolean;
  starting_points: OnboardingStartingPoint[];
  starter_prompts: OnboardingStarterPrompt[];
};

export type CommunityOnboardingSettingsView = {
  tier: OnboardingTier;
  agent_on: boolean;
  welcome_note: string | null;
  default_welcome_note: string;
  intro_channel_name: string | null;
  intro_post_enabled: boolean;
  updated_at: number | null;
};

export const MAX_ONBOARDING_WELCOME_NOTE_LENGTH = 600;

export function normalizeOnboardingWelcomeNote(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_ONBOARDING_WELCOME_NOTE_LENGTH).trim();
}

export function normalizeSafeConnectedAppUrl(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function clipText(raw: string | null | undefined, max: number): string {
  const cleaned = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1).trimEnd()}…`;
}

function ensureSentencePunctuation(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

export function buildDefaultWelcomeNote(input: {
  communityName: string;
  oneLiner?: string | null;
  description?: string | null;
  stageOneGoal?: string | null;
  agentOn: boolean;
}): string {
  const name = clipText(input.communityName, 80) || "this community";
  const oneLiner = clipText(input.oneLiner, 180);
  const description = clipText(input.description, 220);
  const stageGoal = clipText(input.stageOneGoal, 160);

  const lead = oneLiner
    ? ensureSentencePunctuation(oneLiner)
    : description
      ? ensureSentencePunctuation(description)
      : `Welcome to ${name}.`;

  if (stageGoal) {
    return `${lead} A good first step: ${ensureSentencePunctuation(stageGoal.charAt(0).toLowerCase() + stageGoal.slice(1))}`;
  }
  if (input.agentOn) {
    return `${lead} Pick any starting point below, or ask your Guide whenever you want help getting oriented.`;
  }
  return `${lead} Here are the best places to jump in first.`;
}

export function buildOnboardingStartingPoints(input: {
  starterCourse?: {
    moduleName: string;
    firstLessonTitle?: string | null;
    totalLessons: number;
  } | null;
  introChannelName?: string | null;
  nextEvent?: {
    title: string;
    startsAt: string;
  } | null;
  connectedApp?: {
    name: string;
    appUrl?: string | null;
  } | null;
  hasKnowledge?: boolean;
}): OnboardingStartingPoint[] {
  const points: OnboardingStartingPoint[] = [];

  if (input.starterCourse?.moduleName) {
    const courseName = clipText(input.starterCourse.moduleName, 80);
    const lessonTitle = clipText(input.starterCourse.firstLessonTitle, 80);
    const total = Math.max(1, Number(input.starterCourse.totalLessons || 1));
    points.push({
      key: "course",
      kind: "course",
      title: lessonTitle ? `Start ${courseName}` : `Explore ${courseName}`,
      detail: lessonTitle
        ? `Lesson 1 of ${total} · ${lessonTitle}`
        : `${total} ${total === 1 ? "lesson" : "lessons"} ready in Courses`,
      target: { kind: "knowledge" },
    });
  }

  const channelName = clipText(input.introChannelName, 60);
  if (channelName) {
    points.push({
      key: "channel",
      kind: "channel",
      title: `Say hello in #${channelName}`,
      detail: "Meet the group and share what you're working on",
      target: { kind: "channel", name: channelName },
    });
  }

  if (input.nextEvent?.title && input.nextEvent?.startsAt) {
    points.push({
      key: "event",
      kind: "event",
      title: clipText(input.nextEvent.title, 90),
      detail: "Upcoming live session",
      when: input.nextEvent.startsAt,
      target: { kind: "events" },
    });
  }

  const safeAppUrl = normalizeSafeConnectedAppUrl(input.connectedApp?.appUrl);
  const appName = clipText(input.connectedApp?.name, 60);
  if (safeAppUrl && appName) {
    points.push({
      key: "app",
      kind: "app",
      title: `Open ${appName}`,
      detail: "Connected app included with this community",
      target: { kind: "app", url: safeAppUrl, name: appName },
    });
  }

  if (points.length === 0 && input.hasKnowledge) {
    points.push({
      key: "knowledge",
      kind: "course",
      title: "Browse Knowledge & Courses",
      detail: "Guides, notes, and resources from the community",
      target: { kind: "knowledge" },
    });
  }

  return points.slice(0, 4);
}

export function buildOnboardingStarterPrompts(input: {
  communityName: string;
  starterCourseName?: string | null;
  nextEventTitle?: string | null;
  connectedAppName?: string | null;
}): OnboardingStarterPrompt[] {
  const communityName = clipText(input.communityName, 60) || "this community";
  const courseName = clipText(input.starterCourseName, 50);
  const appName = clipText(input.connectedAppName, 40);

  const prompts: OnboardingStarterPrompt[] = [
    {
      label: "Where should I start?",
      prompt: `I just joined ${communityName}. Where is the best place to start first?`,
    },
  ];

  if (courseName) {
    prompts.push({
      label: `Walk me through ${courseName}`,
      prompt: `Can you give me a quick overview of ${courseName} and what I should focus on first?`,
    });
  } else if (input.nextEventTitle) {
    prompts.push({
      label: "What happens each week?",
      prompt: `What live sessions or weekly rhythms happen in ${communityName}?`,
    });
  } else {
    prompts.push({
      label: "What happens here?",
      prompt: `How does ${communityName} work day to day, and what are the best rooms to check first?`,
    });
  }

  if (appName) {
    prompts.push({
      label: `How does ${appName} fit in?`,
      prompt: `How do members use ${appName} alongside ${communityName}?`,
    });
  } else {
    prompts.push({
      label: "How do I get the most out of this?",
      prompt: `What do the most active members in ${communityName} do in their first week?`,
    });
  }

  return prompts.slice(0, 3);
}

export function buildCommunityOnboardingArrival(input: {
  show: boolean;
  isPreview: boolean;
  tier: OnboardingTier;
  agentOn: boolean;
  status: MemberOnboardingStatus;
  activationSequence: number;
  communityName: string;
  memberFirstName?: string | null;
  founderName?: string | null;
  founderAvatarUrl?: string | null;
  activeMemberCount: number;
  customWelcomeNote?: string | null;
  oneLiner?: string | null;
  description?: string | null;
  stageOneGoal?: string | null;
  starterCourse?: {
    moduleName: string;
    firstLessonTitle?: string | null;
    totalLessons: number;
  } | null;
  introChannelName?: string | null;
  nextEvent?: {
    title: string;
    startsAt: string;
  } | null;
  connectedApp?: {
    name: string;
    appUrl?: string | null;
  } | null;
  hasKnowledge?: boolean;
}): CommunityOnboardingArrival {
  const communityName = clipText(input.communityName, 80) || "this community";
  const firstName = clipText(input.memberFirstName, 40);
  const customNote = normalizeOnboardingWelcomeNote(input.customWelcomeNote);
  const defaultNote = buildDefaultWelcomeNote({
    communityName,
    oneLiner: input.oneLiner,
    description: input.description,
    stageOneGoal: input.stageOneGoal,
    agentOn: input.agentOn,
  });

  const startingPoints = buildOnboardingStartingPoints({
    starterCourse: input.starterCourse,
    introChannelName: input.introChannelName,
    nextEvent: input.nextEvent,
    connectedApp: input.connectedApp,
    hasKnowledge: input.hasKnowledge,
  });

  const starterPrompts =
    input.agentOn && input.tier !== "free"
      ? buildOnboardingStarterPrompts({
          communityName,
          starterCourseName: input.starterCourse?.moduleName,
          nextEventTitle: input.nextEvent?.title,
          connectedAppName: input.connectedApp?.name,
        })
      : [];

  return {
    show: input.show,
    is_preview: input.isPreview,
    tier: input.tier,
    agent_on: input.agentOn,
    status: input.status,
    activation_sequence: Math.max(1, Number(input.activationSequence || 1)),
    community_name: communityName,
    founder_name: clipText(input.founderName, 80) || null,
    founder_avatar_url: input.founderAvatarUrl ? String(input.founderAvatarUrl).trim() || null : null,
    active_member_count: Math.max(1, Number(input.activeMemberCount || 1)),
    welcome_headline: firstName
      ? `Welcome to ${communityName}, ${firstName}`
      : `Welcome to ${communityName}`,
    welcome_body: customNote ?? defaultNote,
    using_default_welcome: !customNote,
    starting_points: startingPoints,
    starter_prompts: starterPrompts,
  };
}
