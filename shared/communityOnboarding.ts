// Per-community onboarding pure contract, deterministic builders & Chief of Staff
// concierge synthesis (docs/specs/community-onboarding-v1.md, Slices 1 & 2).
//
// Zero database or model calls: the server gathers only what the requesting
// viewer may already see, and this module builds the calm Day-0 arrival card
// (Free / Guide) and the interactive Concierge Pop-Up + personal starting plan
// (Chief of Staff).

export type OnboardingTier = "free" | "guide" | "chief_of_staff";

export type MemberOnboardingStatus =
  | "not_started"
  | "completed"
  | "skipped"
  | "dismissed";

export type MemberOnboardingDisplayMode =
  | "none"
  | "inline_welcome"
  | "concierge_popup"
  | "skipped_prompt"
  | "active_plan";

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

export type OnboardingPersistedPlanStep = {
  key: string;
  kind: "course" | "channel" | "event" | "app";
  title: string;
  detail: string;
  target_kind: "channel" | "knowledge" | "events" | "app";
  target_value: string | null;
  completed_at: number | null;
};

export type OnboardingStarterPrompt = {
  label: string;
  prompt: string;
};

export type OnboardingFactKind =
  | "goal"
  | "situation"
  | "interest"
  | "skill"
  | "preference";

export type OnboardingQuestionConfig = {
  key: string;
  kind: OnboardingFactKind;
  prompt: string;
  chips: string[];
  optional?: boolean;
};

export type OnboardingFactDraft = {
  kind: OnboardingFactKind;
  label: string;
  body: string;
};

export type OnboardingAnswerInput = {
  key: string;
  kind: OnboardingFactKind;
  answer: string;
};

export type OnboardingSynthesizedPlan = {
  headline_note: string;
  facts: OnboardingFactDraft[];
  starting_plan: OnboardingPersistedPlanStep[];
  intro_draft: string | null;
};

export type CommunityOnboardingArrival = {
  show: boolean;
  mode: MemberOnboardingDisplayMode;
  is_preview: boolean;
  tier: OnboardingTier;
  agent_on: boolean;
  status: MemberOnboardingStatus;
  activation_sequence: number;
  community_name: string;
  member_first_name: string | null;
  founder_name: string | null;
  founder_avatar_url: string | null;
  active_member_count: number;
  welcome_headline: string;
  welcome_body: string;
  using_default_welcome: boolean;
  starting_points: OnboardingStartingPoint[];
  starter_prompts: OnboardingStarterPrompt[];
  // Slice 2 Chief of Staff concierge fields:
  questions: OnboardingQuestionConfig[];
  intro_channel_id: string | null;
  intro_channel_name: string | null;
  intro_post_enabled: boolean;
  intro_posted: boolean;
  starting_plan_steps: OnboardingPersistedPlanStep[];
};

export type CommunityOnboardingSettingsView = {
  tier: OnboardingTier;
  agent_on: boolean;
  welcome_note: string | null;
  default_welcome_note: string;
  intro_channel_id: string | null;
  intro_channel_name: string | null;
  available_intro_channels: Array<{ id: string; name: string }>;
  intro_post_enabled: boolean;
  questions: OnboardingQuestionConfig[];
  default_questions: OnboardingQuestionConfig[];
  using_default_questions: boolean;
  updated_at: number | null;
};

export const MAX_ONBOARDING_WELCOME_NOTE_LENGTH = 600;
export const MAX_ONBOARDING_QUESTIONS = 3;
export const MAX_ONBOARDING_QUESTION_PROMPT_LENGTH = 160;
export const MAX_ONBOARDING_CHIPS_PER_QUESTION = 5;
export const MAX_ONBOARDING_CHIP_LENGTH = 70;
export const MAX_ONBOARDING_FACT_BODY_LENGTH = 240;
export const MAX_ONBOARDING_INTRO_LENGTH = 600;

const ALLOWED_FACT_KINDS = new Set<OnboardingFactKind>([
  "goal",
  "situation",
  "interest",
  "skill",
  "preference",
]);

export const ONBOARDING_FACT_LABELS: Record<OnboardingFactKind, string> = {
  goal: "30-day goal",
  situation: "Starting point",
  interest: "Focus",
  skill: "Brings to the group",
  preference: "Preference",
};

export function isOnboardingFactKind(value: unknown): value is OnboardingFactKind {
  return typeof value === "string" && ALLOWED_FACT_KINDS.has(value as OnboardingFactKind);
}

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

export function normalizeCustomOnboardingQuestions(
  raw: unknown,
): OnboardingQuestionConfig[] | null {
  if (!Array.isArray(raw)) return null;
  const cleaned: OnboardingQuestionConfig[] = [];
  const seenKeys = new Set<string>();
  for (let idx = 0; idx < raw.length && cleaned.length < MAX_ONBOARDING_QUESTIONS; idx++) {
    const item = raw[idx] as Record<string, unknown> | null | undefined;
    if (!item || typeof item !== "object") continue;
    const kind: OnboardingFactKind = isOnboardingFactKind(item.kind)
      ? item.kind
      : idx === 0
        ? "goal"
        : idx === 1
          ? "situation"
          : "interest";
    const prompt = clipText(
      typeof item.prompt === "string" ? item.prompt : "",
      MAX_ONBOARDING_QUESTION_PROMPT_LENGTH,
    );
    if (!prompt) continue;
    const rawKey = clipText(typeof item.key === "string" ? item.key : "", 32)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "");
    const baseKey = rawKey || `${kind}_${idx + 1}`;
    const key = seenKeys.has(baseKey) ? `${baseKey}_${idx + 1}` : baseKey;
    seenKeys.add(key);

    const chips = Array.isArray(item.chips)
      ? Array.from(
          new Set(
            item.chips
              .map((chip) =>
                clipText(typeof chip === "string" ? chip : "", MAX_ONBOARDING_CHIP_LENGTH),
              )
              .filter(Boolean),
          ),
        ).slice(0, MAX_ONBOARDING_CHIPS_PER_QUESTION)
      : [];

    cleaned.push({
      key,
      kind,
      prompt,
      chips,
      ...(item.optional ? { optional: true } : {}),
    });
  }
  return cleaned.length > 0 ? cleaned : null;
}

export function buildDefaultOnboardingQuestions(input: {
  communityName: string;
  stageOneGoal?: string | null;
  starterCourseName?: string | null;
  connectedAppName?: string | null;
}): OnboardingQuestionConfig[] {
  const name = clipText(input.communityName, 50) || "this community";
  const stageGoalChip = clipText(input.stageOneGoal, 56);
  const courseName = clipText(input.starterCourseName, 40);
  const appName = clipText(input.connectedAppName, 40);

  const goalChips = Array.from(
    new Set(
      [
        stageGoalChip || null,
        courseName ? `Work through ${courseName} and apply it` : null,
        appName ? `Get up and running with ${appName}` : null,
        "Get my first quick win in 30 days",
        "Build steady momentum with feedback",
        "Learn the playbook and meet peers",
      ].filter((chip): chip is string => Boolean(chip)),
    ),
  ).slice(0, 4);

  return [
    {
      key: "goal",
      kind: "goal",
      prompt: `What are you hoping to get out of ${name} in the next 30 days?`,
      chips: goalChips,
    },
    {
      key: "situation",
      kind: "situation",
      prompt: "Where are you starting from right now?",
      chips: [
        "Just getting started from scratch",
        "Already building — looking to level up",
        "Have something live and want sharper results",
        "Exploring and meeting the group first",
      ],
    },
    {
      key: "interest",
      kind: "interest",
      prompt: "What's the biggest thing you want help with—or can share with others?",
      chips: [
        "Getting clear on my next steps",
        "Feedback on what I'm building",
        "Accountability and regular check-ins",
        "Connecting with people on a similar path",
      ],
      optional: true,
    },
  ];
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

function toPersistedStep(
  point: OnboardingStartingPoint,
  customDetail?: string,
): OnboardingPersistedPlanStep {
  return {
    key: point.key,
    kind: point.kind,
    title: point.title,
    detail: customDetail ?? point.detail,
    target_kind: point.target.kind,
    target_value:
      point.target.kind === "channel"
        ? point.target.name
        : point.target.kind === "app"
          ? point.target.url
          : null,
    completed_at: null,
  };
}

function lowercaseLead(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // Keep acronyms like "AI" or "B2B" uppercase.
  if (trimmed.length >= 2 && trimmed[0] === trimmed[0].toUpperCase() && trimmed[1] === trimmed[1].toUpperCase()) {
    return trimmed;
  }
  return trimmed.charAt(0).toLowerCase() + trimmed.slice(1);
}

// Deterministic, allowance-safe synthesizer for Beat 2 of Chief of Staff onboarding:
// ranks the real community starting points around the member's answers, prepares
// concise editable People Facts for explicit confirmation, and drafts a natural
// optional intro post.
export function synthesizeMemberOnboardingPlan(input: {
  memberFirstName?: string | null;
  communityName: string;
  answers: OnboardingAnswerInput[];
  startingPoints: OnboardingStartingPoint[];
  introChannelName?: string | null;
  introPostEnabled: boolean;
}): OnboardingSynthesizedPlan {
  const facts: OnboardingFactDraft[] = [];
  const seenKinds = new Set<OnboardingFactKind>();

  for (const item of input.answers) {
    if (!isOnboardingFactKind(item.kind)) continue;
    const body = clipText(item.answer, MAX_ONBOARDING_FACT_BODY_LENGTH);
    if (!body) continue;
    if (seenKinds.has(item.kind)) continue;
    seenKinds.add(item.kind);
    facts.push({
      kind: item.kind,
      label: ONBOARDING_FACT_LABELS[item.kind],
      body,
    });
  }

  const goalFact = facts.find((f) => f.kind === "goal")?.body ?? null;
  const situationFact = facts.find((f) => f.kind === "situation")?.body ?? null;
  const focusFact = facts.find((f) => f.kind === "interest" || f.kind === "skill")?.body ?? null;

  const combinedText = `${goalFact ?? ""} ${situationFact ?? ""} ${focusFact ?? ""}`.toLowerCase();
  const wantsConnection =
    /connect|meet|peer|group|feedback|community|accountability|intro/.test(combinedText);
  const wantsApp = /app|tool|launch|setup|workflow|connect/.test(combinedText);
  const isBeginner = /scratch|start|new|first|orient|playbook|learn/.test(combinedText);

  const scored = input.startingPoints.map((point, index) => {
    let score = 10 - index;
    if (point.kind === "course" && isBeginner) score += 6;
    if (point.kind === "channel" && wantsConnection) score += 6;
    if (point.kind === "event" && wantsConnection) score += 4;
    if (point.kind === "app" && wantsApp) score += 5;
    return { point, score };
  });
  scored.sort((a, b) => b.score - a.score);

  const starting_plan = scored.slice(0, 3).map(({ point }) => {
    if (point.kind === "course" && goalFact) {
      return toPersistedStep(point, `${point.detail} — great first move toward your goal`);
    }
    if (point.kind === "channel" && goalFact) {
      return toPersistedStep(point, "Share your 30-day goal and meet people on a similar path");
    }
    return toPersistedStep(point);
  });

  const firstName = clipText(input.memberFirstName, 40);
  let intro_draft: string | null = null;
  if (input.introPostEnabled && input.introChannelName && (goalFact || situationFact)) {
    const greeting = firstName ? `Hey everyone! I'm ${firstName}.` : "Hey everyone!";
    const parts: string[] = [greeting];
    if (situationFact && goalFact) {
      parts.push(
        `Right now I'm ${lowercaseLead(situationFact.replace(/[.!?]+$/, ""))}, and over the next 30 days I'm focused on ${lowercaseLead(goalFact.replace(/[.!?]+$/, ""))}.`,
      );
    } else if (goalFact) {
      parts.push(
        `Over the next 30 days I'm focused on ${lowercaseLead(goalFact.replace(/[.!?]+$/, ""))}.`,
      );
    } else if (situationFact) {
      parts.push(
        `Right now I'm ${lowercaseLead(situationFact.replace(/[.!?]+$/, ""))}.`,
      );
    }
    if (focusFact) {
      parts.push(
        `Excited to dive into ${lowercaseLead(focusFact.replace(/[.!?]+$/, ""))} with you all!`,
      );
    } else {
      parts.push("Excited to learn and build alongside you all.");
    }
    intro_draft = clipText(parts.join(" "), MAX_ONBOARDING_INTRO_LENGTH);
  }

  const headline_note = goalFact
    ? `Tailored around your goal: ${clipText(goalFact, 110)}`
    : `Tailored for your start in ${clipText(input.communityName, 60) || "this community"}`;

  return {
    headline_note,
    facts,
    starting_plan,
    intro_draft,
  };
}

export function resolveOnboardingDisplayMode(input: {
  isHostRole: boolean;
  isPreview: boolean;
  tier: OnboardingTier;
  agentOn: boolean;
  status: MemberOnboardingStatus;
  dismissedAt?: number | null;
  hasActivePlanSteps: boolean;
}): MemberOnboardingDisplayMode {
  if (input.isPreview) {
    return input.tier === "chief_of_staff" && input.agentOn
      ? "concierge_popup"
      : "inline_welcome";
  }
  if (input.isHostRole) return "none";

  const isConciergeEligible = input.tier === "chief_of_staff" && input.agentOn;
  if (input.status === "dismissed") return "none";
  if (input.status === "not_started") {
    return isConciergeEligible ? "concierge_popup" : "inline_welcome";
  }
  if (input.status === "skipped") {
    if (input.dismissedAt) return "none";
    return isConciergeEligible ? "skipped_prompt" : "none";
  }
  if (input.status === "completed") {
    if (input.dismissedAt || !input.hasActivePlanSteps) return "none";
    return "active_plan";
  }
  return "none";
}

export function buildCommunityOnboardingArrival(input: {
  show: boolean;
  mode?: MemberOnboardingDisplayMode;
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
  introChannelId?: string | null;
  introChannelName?: string | null;
  introPostEnabled?: boolean;
  introPosted?: boolean;
  customQuestions?: OnboardingQuestionConfig[] | null;
  startingPlanSteps?: OnboardingPersistedPlanStep[];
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
  const firstName = clipText(input.memberFirstName, 40) || null;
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

  const defaultQuestions = buildDefaultOnboardingQuestions({
    communityName,
    stageOneGoal: input.stageOneGoal,
    starterCourseName: input.starterCourse?.moduleName,
    connectedAppName: input.connectedApp?.name,
  });
  const questions =
    input.tier === "chief_of_staff" && input.agentOn
      ? (normalizeCustomOnboardingQuestions(input.customQuestions) ?? defaultQuestions)
      : [];

  const mode: MemberOnboardingDisplayMode =
    input.mode ??
    (input.show
      ? input.tier === "chief_of_staff" && input.agentOn
        ? "concierge_popup"
        : "inline_welcome"
      : "none");

  return {
    show: input.show && mode !== "none",
    mode,
    is_preview: input.isPreview,
    tier: input.tier,
    agent_on: input.agentOn,
    status: input.status,
    activation_sequence: Math.max(1, Number(input.activationSequence || 1)),
    community_name: communityName,
    member_first_name: firstName,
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
    questions,
    intro_channel_id: input.introChannelId ?? null,
    intro_channel_name: clipText(input.introChannelName, 60) || null,
    intro_post_enabled: input.introPostEnabled !== false,
    intro_posted: Boolean(input.introPosted),
    starting_plan_steps: input.startingPlanSteps ?? [],
  };
}
