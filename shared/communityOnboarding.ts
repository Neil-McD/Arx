// Per-community onboarding pure contract, deterministic builders & chat-centric
// Chief of Staff concierge helpers (docs/specs/community-onboarding-v1.md).
//
// Free & Guide: calm borderless Home welcome + starting points (+ Guide Q&A chips).
// Chief of Staff: focused centered Welcome Chat Pop-Up where the agent welcomes
// new members like a human host, orients them, and quietly takes structured
// notes for the member's ontology, Member Board, and Daily Founder Brief.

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

export type OnboardingFactDraft = {
  kind: OnboardingFactKind;
  label: string;
  body: string;
};

export type OnboardingChatMessage = {
  role: "assistant" | "user";
  text: string;
};

export type OnboardingChatTurnResult = {
  reply: string;
  ready_to_save: boolean;
  facts: OnboardingFactDraft[];
  starting_plan: OnboardingPersistedPlanStep[];
  intro_draft: string | null;
  used_fallback?: boolean;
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
  // Chief of Staff chat-centric concierge fields:
  concierge_opening: string;
  concierge_quick_replies: string[];
  learning_focus: string;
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
  learning_focus: string | null;
  default_learning_focus: string;
  intro_channel_id: string | null;
  intro_channel_name: string | null;
  available_intro_channels: Array<{ id: string; name: string }>;
  intro_post_enabled: boolean;
  updated_at: number | null;
};

export const MAX_ONBOARDING_WELCOME_NOTE_LENGTH = 600;
export const MAX_ONBOARDING_LEARNING_FOCUS_LENGTH = 400;
export const MAX_ONBOARDING_FACT_BODY_LENGTH = 240;
export const MAX_ONBOARDING_INTRO_LENGTH = 600;
export const MAX_ONBOARDING_CHAT_MESSAGE_LENGTH = 800;

const ALLOWED_FACT_KINDS = new Set<OnboardingFactKind>([
  "goal",
  "situation",
  "interest",
  "skill",
  "preference",
]);

export const ONBOARDING_FACT_LABELS: Record<OnboardingFactKind, string> = {
  goal: "Goal",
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

export function normalizeOnboardingLearningFocus(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_ONBOARDING_LEARNING_FOCUS_LENGTH).trim();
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

export function buildDefaultLearningFocus(input: {
  communityName: string;
  stageOneGoal?: string | null;
}): string {
  const goal = clipText(input.stageOneGoal, 120);
  if (goal) {
    return `Learn what brought them here, their 30-day goal, and where they are starting relative to "${goal}".`;
  }
  const name = clipText(input.communityName, 60) || "this community";
  return `Learn what brought them to ${name}, what they want to accomplish over the next 30 days, and where they're starting from so I can point them to the best first step.`;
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

export function buildConciergeOpeningMessage(input: {
  communityName: string;
  memberFirstName?: string | null;
  founderName?: string | null;
  customWelcomeNote?: string | null;
  oneLiner?: string | null;
}): string {
  const name = clipText(input.communityName, 70) || "this community";
  const firstName = clipText(input.memberFirstName, 40);
  const founderFirst = clipText(input.founderName, 40).split(/\s+/)[0] || "";
  const custom = normalizeOnboardingWelcomeNote(input.customWelcomeNote);

  const hi = firstName ? `Hey ${firstName} — welcome to ${name}!` : `Welcome to ${name}!`;
  const hostIntro = founderFirst
    ? `I'm ${founderFirst}'s community guide here.`
    : "I'm your community guide here.";

  if (custom) {
    return `${hi} ${ensureSentencePunctuation(custom)} What brought you in, and what are you hoping to make happen over the next 30 days?`;
  }
  const oneLiner = clipText(input.oneLiner, 140);
  if (oneLiner) {
    return `${hi} ${hostIntro} So I can point you straight to the best place to start: what brought you in, and what are you hoping to make happen over the next 30 days?`;
  }
  return `${hi} ${hostIntro} Real quick so I can tailor your start: what brought you in, and what are you hoping to accomplish first?`;
}

export function buildConciergeQuickReplies(input: {
  stageOneGoal?: string | null;
  starterCourseName?: string | null;
  connectedAppName?: string | null;
}): string[] {
  const stageGoal = clipText(input.stageOneGoal, 60);
  const courseName = clipText(input.starterCourseName, 40);
  const appName = clipText(input.connectedAppName, 40);

  const picks = Array.from(
    new Set(
      [
        stageGoal ? `I'm here to ${stageGoal.charAt(0).toLowerCase()}${stageGoal.slice(1).replace(/[.!?]+$/, "")}` : null,
        courseName ? `Just getting started — want to dive into ${courseName}` : null,
        appName ? `Already using ${appName} and want to get sharper results` : null,
        "Just getting started and want a clear first step",
        "Already building and looking for feedback from peers",
        "Exploring the group and seeing what's happening this week",
      ].filter((x): x is string => Boolean(x)),
    ),
  );
  return picks.slice(0, 3);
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

export function rankStartingPlanFromText(
  text: string,
  startingPoints: OnboardingStartingPoint[],
): OnboardingPersistedPlanStep[] {
  const lower = text.toLowerCase();
  const wantsConnection =
    /connect|meet|peer|group|feedback|community|accountability|intro/.test(lower);
  const wantsApp = /app|tool|launch|setup|workflow|connect|campaign/.test(lower);
  const isBeginner = /scratch|start|new|first|orient|playbook|learn|course/.test(lower);

  const scored = startingPoints.map((point, index) => {
    let score = 10 - index;
    if (point.kind === "course" && isBeginner) score += 6;
    if (point.kind === "channel" && wantsConnection) score += 6;
    if (point.kind === "event" && wantsConnection) score += 4;
    if (point.kind === "app" && wantsApp) score += 5;
    return { point, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 3).map(({ point }) => toPersistedStep(point));
}

export function sanitizeExtractedFacts(raw: unknown): OnboardingFactDraft[] {
  if (!Array.isArray(raw)) return [];
  const out: OnboardingFactDraft[] = [];
  const seen = new Set<OnboardingFactKind>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (!isOnboardingFactKind(obj.kind)) continue;
    if (seen.has(obj.kind)) continue;
    const body = clipText(
      typeof obj.body === "string" ? obj.body : "",
      MAX_ONBOARDING_FACT_BODY_LENGTH,
    );
    if (!body) continue;
    seen.add(obj.kind);
    out.push({
      kind: obj.kind,
      label: ONBOARDING_FACT_LABELS[obj.kind],
      body,
    });
    if (out.length >= 3) break;
  }
  return out;
}

export function parseOnboardingChatModelResponse(rawText: string): {
  reply: string;
  ready_to_save: boolean;
  facts: OnboardingFactDraft[];
  intro_draft: string | null;
} | null {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return null;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]?.trim();
  const candidate = fenced ?? trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
      const reply = clipText(typeof parsed.reply === "string" ? parsed.reply : "", 900);
      if (reply) {
        const facts = sanitizeExtractedFacts(parsed.facts);
        const introDraft =
          typeof parsed.intro_draft === "string"
            ? clipText(parsed.intro_draft, MAX_ONBOARDING_INTRO_LENGTH) || null
            : null;
        const readyToSave =
          typeof parsed.ready_to_save === "boolean"
            ? parsed.ready_to_save
            : facts.length > 0;
        return {
          reply,
          ready_to_save: readyToSave,
          facts,
          intro_draft: introDraft,
        };
      }
    } catch {
      // Fall through to plain-text handling.
    }
  }

  return null;
}

export function isVagueOnboardingFirstReply(raw: string): boolean {
  const cleaned = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return true;
  const normalized = cleaned
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const words = normalized ? normalized.split(" ") : [];

  if (cleaned.length < 16 || words.length <= 3) {
    return true;
  }

  if (words.length <= 7) {
    if (
      /^(hi|hey|hello|yo|sup|howdy|glad to be here|excited to be here|happy to be here|just (looking|exploring|checking|browsing)|not sure|no idea|seeing what|here to (learn|connect|network|explore|grow))/i.test(
        normalized,
      )
    ) {
      return true;
    }
    if (
      /^(i want to |want to |hoping to |looking to |trying to |i'd like to )?(grow( my business| faster)?|learn( more| new things| a lot)?|make( more)? money|get better|level up|network|meet people|connect with (people|others)|see what('s| is) here)$/i.test(
        normalized,
      )
    ) {
      return true;
    }
  }

  return false;
}

// Graceful fallback when AI allowance is exhausted, provider fails, or founder
// is testing inside Settings preview mode ($0 AI spend).
export function buildFallbackOnboardingChatReply(input: {
  memberFirstName?: string | null;
  communityName: string;
  userMessages: string[];
  startingPoints: OnboardingStartingPoint[];
  introChannelName?: string | null;
  introPostEnabled: boolean;
}): OnboardingChatTurnResult {
  const cleanedMessages = input.userMessages
    .map((m) => m.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const latest = cleanedMessages[cleanedMessages.length - 1] ?? "";
  const combined = cleanedMessages.join(" ");
  const userTurns = cleanedMessages.length;

  const startingPlan = rankStartingPlanFromText(combined, input.startingPoints);
  const topStep = startingPlan[0] ?? null;

  // If the first reply is short or very broad/vague, ask one warm, specific
  // follow-up question before summarizing notes so the builder gets real context.
  if (userTurns === 1 && isVagueOnboardingFirstReply(latest)) {
    const mentionsBusiness = /\b(grow|business|scale|money|revenue|clients?|sales?)\b/i.test(
      latest,
    );
    const followUp = mentionsBusiness
      ? `Love that${input.memberFirstName ? `, ${input.memberFirstName}` : ""} — what kind of business or project are you working on right now, and what's the #1 bottleneck you'd love to crack in the next 30 days?`
      : `Glad you're here${input.memberFirstName ? `, ${input.memberFirstName}` : ""}! To point you to the most useful corner of ${input.communityName} first — what are you working on right now, or what's one win you'd love to make happen over the next month?`;
    return {
      reply: followUp,
      ready_to_save: false,
      facts: [],
      starting_plan: startingPlan,
      intro_draft: null,
      used_fallback: true,
    };
  }

  // Drop a vague Turn 1 opener (like "hi" or "grow my business") when Turn 2
  // gave the real concrete detail so profile notes stay sharp and useful.
  const substantiveMessages =
    userTurns >= 2 && isVagueOnboardingFirstReply(cleanedMessages[0] ?? "")
      ? cleanedMessages.slice(1)
      : cleanedMessages;

  const facts: OnboardingFactDraft[] = [];
  if (substantiveMessages[0]) {
    facts.push({
      kind: "goal",
      label: ONBOARDING_FACT_LABELS.goal,
      body: clipText(substantiveMessages[0], MAX_ONBOARDING_FACT_BODY_LENGTH),
    });
  }
  if (substantiveMessages[1]) {
    facts.push({
      kind: "situation",
      label: ONBOARDING_FACT_LABELS.situation,
      body: clipText(substantiveMessages[1], MAX_ONBOARDING_FACT_BODY_LENGTH),
    });
  }

  const firstStepLine = topStep
    ? `Your best first move is **${topStep.title}** (${topStep.detail}).`
    : `You're all set to jump into ${input.communityName}.`;
  const reply = `Love that — thanks for sharing${input.memberFirstName ? `, ${input.memberFirstName}` : ""}. ${firstStepLine} I jotted down a quick note below so your Guide and host can tailor things around that—confirm whenever it looks right.`;

  const firstName = clipText(input.memberFirstName, 40);
  const goalSnippet = clipText(facts[0]?.body ?? latest, 140).replace(/[.!?]+$/, "");
  const introDraft =
    input.introPostEnabled && input.introChannelName && goalSnippet
      ? clipText(
          `${firstName ? `Hey everyone! I'm ${firstName}. ` : "Hey everyone! "}Excited to be here — ${goalSnippet}. Looking forward to connecting with you all!`,
          MAX_ONBOARDING_INTRO_LENGTH,
        )
      : null;

  return {
    reply,
    ready_to_save: facts.length > 0,
    facts,
    starting_plan: startingPlan,
    intro_draft: introDraft,
    used_fallback: true,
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
  customLearningFocus?: string | null;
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

  const learningFocus =
    normalizeOnboardingLearningFocus(input.customLearningFocus) ??
    buildDefaultLearningFocus({
      communityName,
      stageOneGoal: input.stageOneGoal,
    });

  const conciergeOpening = buildConciergeOpeningMessage({
    communityName,
    memberFirstName: firstName,
    founderName: input.founderName,
    customWelcomeNote: customNote,
    oneLiner: input.oneLiner,
  });

  const conciergeQuickReplies =
    input.tier === "chief_of_staff" && input.agentOn
      ? buildConciergeQuickReplies({
          stageOneGoal: input.stageOneGoal,
          starterCourseName: input.starterCourse?.moduleName,
          connectedAppName: input.connectedApp?.name,
        })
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
    concierge_opening: conciergeOpening,
    concierge_quick_replies: conciergeQuickReplies,
    learning_focus: learningFocus,
    intro_channel_id: input.introChannelId ?? null,
    intro_channel_name: clipText(input.introChannelName, 60) || null,
    intro_post_enabled: input.introPostEnabled !== false,
    intro_posted: Boolean(input.introPosted),
    starting_plan_steps: input.startingPlanSteps ?? [],
  };
}
