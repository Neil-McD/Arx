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
  | { kind: "knowledge"; moduleId?: string }
  | { kind: "events" }
  | { kind: "app"; url: string; name: string };

export type OnboardingStartingPoint = {
  key: string;
  kind: "course" | "channel" | "event" | "app";
  title: string;
  detail: string;
  target: OnboardingStartingPointTarget;
  primary?: boolean;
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
  is_returning_member?: boolean;
  tier: OnboardingTier;
  agent_on: boolean;
  status: MemberOnboardingStatus;
  activation_sequence: number;
  community_name: string;
  community_avatar_url: string | null;
  community_banner_url: string | null;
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
// Strict two-question cap: Question #1 is in the opening greeting; the guide
// may ask at most ONE follow-up question after member turn #1, and must wrap
// up with zero further questions on member turn #2.
export const MAX_ONBOARDING_USER_TURNS = 2;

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
    return `${lead} You can also ask your Guide for help.`;
  }
  return lead;
}

// The guide's hello: who it is, what it does for the member, then one easy
// question. Paragraphs are separated by a blank line. The middle paragraph is
// fixed by Polynet so the guide never promises something it can't do; the
// founder's welcome note is passed on in their name.
export const CONCIERGE_GUIDE_PROMISE =
  "I'll get to know what you're working on, point you to the right lessons and people, and you can ask me anything, any time.";
export const CONCIERGE_FIRST_QUESTION = "To start, what brought you here?";
export const CONCIERGE_RETURNING_FIRST_QUESTION = "What are you working on right now?";

export function buildConciergeOpeningMessage(input: {
  communityName: string;
  memberFirstName?: string | null;
  founderName?: string | null;
  customWelcomeNote?: string | null;
  isReturningMember?: boolean;
}): string {
  const name = clipText(input.communityName, 70) || "this community";
  const firstName = clipText(input.memberFirstName, 40);
  const founderFirst = clipText(input.founderName, 40).split(/\s+/)[0] || "";
  const custom = normalizeOnboardingWelcomeNote(input.customWelcomeNote);

  if (input.isReturningMember) {
    const hi = firstName
      ? `Hey ${firstName} — we haven't properly met yet.`
      : "Hey — we haven't properly met yet.";
    const who = founderFirst
      ? `I'm the guide here, set up by ${founderFirst} to help around ${name}.`
      : `I'm the guide here, set up to help around ${name}.`;
    return [
      `${hi} ${who}`,
      CONCIERGE_GUIDE_PROMISE,
      CONCIERGE_RETURNING_FIRST_QUESTION,
    ].join("\n\n");
  }

  const hi = firstName ? `Hey ${firstName}, welcome in.` : "Welcome in.";
  const who = founderFirst
    ? `I'm the guide here. ${founderFirst} set me up so nobody has to figure out ${name} alone.`
    : `I'm the guide here, so nobody has to figure out ${name} alone.`;
  const paragraphs = [`${hi} ${who}`];
  if (custom) {
    const note = ensureSentencePunctuation(custom);
    paragraphs.push(
      founderFirst ? `${founderFirst} asked me to pass this on: "${note}"` : `A note from your host: "${note}"`,
    );
  }
  paragraphs.push(CONCIERGE_GUIDE_PROMISE, CONCIERGE_FIRST_QUESTION);
  return paragraphs.join("\n\n");
}

// Short answers to "what brought you here?", each a different kind of
// arrival so a tap says something.
export function buildConciergeQuickReplies(): string[] {
  return ["Just getting started", "Already building something", "Mostly looking around"];
}

export type OnboardingStarterCourse = {
  moduleId: string;
  moduleName: string;
  onlyCourse: boolean;
  firstLessonTitle?: string | null;
  totalLessons: number;
};

export function buildOnboardingStartingPoints(input: {
  starterCourse?: OnboardingStarterCourse | null;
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
      target: { kind: "knowledge", moduleId: input.starterCourse.moduleId },
      primary: input.starterCourse.onlyCourse,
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
          : point.target.kind === "knowledge" ? point.target.moduleId ?? null : null,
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

const PURE_FILLER_PATTERN =
  /^(hi|hey|hello|yo|sup|howdy|thanks|thank you|thx|ok|okay|sure|nope|no|none|nothing|nothing yet|nothing specific|nothing specific yet|not sure|not sure yet|idk|i don'?t know|no idea|just browsing|just looking|just checking it out)$/i;

const QUICK_SITUATION_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /^just getting started$/i, label: "Just getting started" },
  { pattern: /^already building something$/i, label: "Already building something" },
];

function clipAtWordBoundary(raw: string, max: number): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length <= max) return cleaned;
  const sliced = cleaned.slice(0, max - 1);
  const lastSpace = sliced.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(max * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.trimEnd()}…`;
}

function lowerFirstIfNotAcronym(text: string): string {
  if (/^[A-Z][a-z]/.test(text)) {
    return text.charAt(0).toLowerCase() + text.slice(1);
  }
  return text;
}

function swapFirstPersonToSecond(text: string): string {
  return text
    .replace(/\bI['’]m\b/gi, "you're")
    .replace(/\bI am\b/gi, "you're")
    .replace(/\bI was\b/gi, "you were")
    .replace(/\bI['’]ve\b/gi, "you've")
    .replace(/\bI['’]d\b/gi, "you'd")
    .replace(/\bI['’]ll\b/gi, "you'll")
    .replace(/\bmyself\b/gi, "yourself")
    .replace(/\bmine\b/gi, "yours")
    .replace(/\bmy\b/gi, "your")
    .replace(/\bI\b/g, "you")
    .replace(/\bi\b/g, "you")
    .replace(/\bme\b/gi, "you");
}

// Turns a member's own words into a short, natural second-person mirror so the
// guide repeats back what it heard instead of replying with generic filler.
export function reflectMemberAnswer(raw: string): string | null {
  const cleaned = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?]+$/, "")
    .trim();
  if (!cleaned || PURE_FILLER_PATTERN.test(cleaned)) {
    return null;
  }

  const clipped = clipAtWordBoundary(cleaned, 110);
  if (/^just getting started$/i.test(clipped)) return "you're just getting started";
  if (/^already building something$/i.test(clipped)) return "you're already building something";
  if (/^mostly looking around$/i.test(clipped)) return "you're mostly looking around";

  const swapped = swapFirstPersonToSecond(clipped);
  if (
    /^you\b/i.test(swapped) ||
    /^your\s+\w+\s+(is|are|was|were|will|has|have|can|needs?)\b/i.test(swapped)
  ) {
    return swapped.charAt(0).toLowerCase() + swapped.slice(1);
  }
  if (/^(want|need|hope|plan|aim)\s+to\b/i.test(swapped)) {
    return `you ${lowerFirstIfNotAcronym(swapped)}`;
  }
  if (/^(hoping|looking|trying|working|building|starting|running|launching|growing|learning|scaling|exploring)\b/i.test(swapped)) {
    return `you're ${lowerFirstIfNotAcronym(swapped)}`;
  }
  if (/^(launch|grow|build|start|scale|get|find|learn|make|ship|create|land|close|reach|hit|fix|automate|move|migrate)\b/i.test(swapped)) {
    return `you want to ${lowerFirstIfNotAcronym(swapped)}`;
  }
  return `you're focused on ${lowerFirstIfNotAcronym(swapped)}`;
}

// Enforces the guide's two-question cap on any reply text:
// - allowQuestion: false -> strips any accidental question sentences (zero `?` on wrap-up).
// - allowQuestion: true  -> keeps at most ONE question sentence (never stacked double-questions).
export function enforceOnboardingReplyQuestionCap(
  reply: string,
  options: { allowQuestion: boolean; fallbackClosing?: string },
): string {
  const normalized = String(reply ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return options.fallbackClosing ?? "";

  const sentences = normalized
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);

  if (!options.allowQuestion) {
    const kept = sentences.filter((sentence) => !sentence.includes("?"));
    if (kept.length > 0) {
      return kept.join(" ");
    }
    return options.fallbackClosing ?? normalized.replace(/\?/g, ".");
  }

  const kept: string[] = [];
  let questionsSeen = 0;
  for (const sentence of sentences) {
    if (sentence.includes("?")) {
      if (questionsSeen >= 1) continue;
      questionsSeen += 1;
    }
    kept.push(sentence);
  }
  return kept.join(" ") || normalized;
}

function extractSubstantiveFallbackFacts(cleanedMessages: string[]): OnboardingFactDraft[] {
  const userTurns = cleanedMessages.length;
  const first = cleanedMessages[0] ?? "";
  const second = cleanedMessages[1] ?? "";

  if (userTurns === 1) {
    const quickSituation = QUICK_SITUATION_PATTERNS.find((entry) => entry.pattern.test(first));
    if (quickSituation) {
      return [
        {
          kind: "situation",
          label: ONBOARDING_FACT_LABELS.situation,
          body: quickSituation.label,
        },
      ];
    }
    if (isVagueOnboardingFirstReply(first)) {
      return [];
    }
    return [
      {
        kind: "goal",
        label: ONBOARDING_FACT_LABELS.goal,
        body: clipText(first, MAX_ONBOARDING_FACT_BODY_LENGTH),
      },
    ];
  }

  // Two or more turns: drop a vague Turn 1 opener when Turn 2 gave real detail;
  // preserve structured starting-point chips (e.g. "Just getting started") as
  // situation alongside a concrete Turn 2 goal, and never save pure filler.
  const firstQuickSituation = QUICK_SITUATION_PATTERNS.find((entry) => entry.pattern.test(first));
  const firstIsVague = isVagueOnboardingFirstReply(first);
  const secondIsFiller = PURE_FILLER_PATTERN.test(second.replace(/[.!?]+$/, "").trim());
  const substantiveMessages =
    firstIsVague && !secondIsFiller
      ? cleanedMessages.slice(1)
      : secondIsFiller
        ? cleanedMessages.slice(0, 1).filter((msg) => !PURE_FILLER_PATTERN.test(msg.replace(/[.!?]+$/, "").trim()))
        : cleanedMessages;

  const facts: OnboardingFactDraft[] = [];
  if (substantiveMessages.length === 1 && QUICK_SITUATION_PATTERNS.some((entry) => entry.pattern.test(substantiveMessages[0]!))) {
    facts.push({
      kind: "situation",
      label: ONBOARDING_FACT_LABELS.situation,
      body: clipText(substantiveMessages[0], MAX_ONBOARDING_FACT_BODY_LENGTH),
    });
    return facts;
  }

  if (substantiveMessages[0] && !/^mostly looking around$/i.test(substantiveMessages[0])) {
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
  } else if (firstQuickSituation && facts.length === 1 && facts[0]?.kind === "goal") {
    facts.push({
      kind: "situation",
      label: ONBOARDING_FACT_LABELS.situation,
      body: firstQuickSituation.label,
    });
  }
  return facts;
}

function buildFallbackIntroDraft(input: {
  memberFirstName?: string | null;
  introChannelName?: string | null;
  introPostEnabled: boolean;
  facts: OnboardingFactDraft[];
  latest: string;
}): string | null {
  if (!input.introPostEnabled || !input.introChannelName) return null;
  const source = input.facts[0]?.body ?? "";
  const goalSnippet = clipText(source || (PURE_FILLER_PATTERN.test(input.latest) ? "" : input.latest), 140).replace(
    /[.!?]+$/,
    "",
  );
  if (!goalSnippet) return null;
  const firstName = clipText(input.memberFirstName, 40);
  return clipText(
    `${firstName ? `Hey everyone! I'm ${firstName}. ` : "Hey everyone! "}Glad to be here — ${goalSnippet}. Looking forward to connecting with you all!`,
    MAX_ONBOARDING_INTRO_LENGTH,
  );
}

export function buildOnboardingChatSystemPrompt(input: {
  communityName: string;
  memberFirstName?: string | null;
  founderName?: string | null;
  learningFocus: string;
  startingPoints: OnboardingStartingPoint[];
  communityOneLiner?: string | null;
  handbookExcerpt?: string | null;
  introChannelName?: string | null;
  introPostEnabled: boolean;
  userTurnNumber: number;
}): string {
  const founderFirst = clipText(input.founderName, 40).split(/\s+/)[0] || null;
  const startingPointsText = input.startingPoints.length
    ? input.startingPoints
        .map((p) => `- ${p.title} (${p.detail})`)
        .join("\n")
    : "- Community rooms and discussions";
  const isFinalTurn = input.userTurnNumber >= MAX_ONBOARDING_USER_TURNS;

  const turnRule = isFinalTurn
    ? [
        `- This is member reply #${input.userTurnNumber} — the FINAL turn of the welcome. DO NOT ask another question (zero question marks).`,
        "- Briefly repeat back what you heard across their replies in plain, natural words so they feel genuinely understood.",
        "- Recommend ONE specific real starting point from the list above, extract concise structured notes in facts, and set ready_to_save: true.",
      ].join("\n")
    : [
        "- Question #1 was already asked in your opening greeting. You may ask AT MOST ONE follow-up question in the entire welcome — never two questions in one message, and never a third question.",
        "- If their first reply is short or broad (for example 'Just getting started', 'Already building something', 'Mostly looking around', 'hi', or 'grow my business' without naming what they're working on or a concrete goal): briefly repeat back what they just told you, ask ONE warm, specific follow-up question, and set ready_to_save: false. If they gave a clear starting point (like 'Just getting started' or 'Already building something'), you may include that single concise situation note in facts; leave facts: [] for pure filler like 'hi'.",
        "- If their first reply already gave concrete context (what they're building/doing or a clear target/challenge): repeat back what you heard in plain words, recommend ONE specific real starting point from the list above, extract their structured notes in facts, set ready_to_save: true, and DO NOT ask another question (zero question marks).",
      ].join("\n");

  return [
    `You are ${input.communityName}'s guide${founderFirst ? ` (set up by ${founderFirst})` : ""}, welcoming ${input.memberFirstName ?? "a new member"} at the door.`,
    "Speak like a warm, attentive host: 2-3 short, plain sentences, grounded and natural, zero corporate fluff or generic filler ('Love that!', 'Thanks for sharing!'), never a bulleted survey.",
    `What ${founderFirst ?? "the founder"} wants to learn naturally from new members: ${input.learningFocus}`,
    `Real starting points in ${input.communityName}:\n${startingPointsText}`,
    ...(input.communityOneLiner ? [`Community summary: ${input.communityOneLiner}`] : []),
    ...(input.handbookExcerpt ? [`Community handbook (excerpt):\n${input.handbookExcerpt}`] : []),
    [
      `Conversation rules (member reply #${input.userTurnNumber} of max ${MAX_ONBOARDING_USER_TURNS}):`,
      "- Always begin by naturally repeating back / reflecting what the member just told you in plain words so they know you actually listened.",
      "- Quietly extract concise, accurate structured profile notes ONLY from what the member explicitly stated (never invent facts, and never save pure filler like 'hi' or 'not sure yet'). Allowed kinds: goal, situation, interest, skill, preference.",
      turnRule,
      input.introPostEnabled && input.introChannelName
        ? `- When ready_to_save is true and you have real context from them, also write intro_draft: a natural, warm 2-sentence hello in their voice for #${input.introChannelName}.`
        : "- Set intro_draft to null.",
      'Return ONLY valid JSON with keys: {"reply": string, "ready_to_save": boolean, "facts": [{"kind": "goal"|"situation"|"interest"|"skill"|"preference", "body": string}], "intro_draft": string|null}.',
    ].join("\n"),
  ].join("\n\n");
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
  const firstName = clipText(input.memberFirstName, 40);
  const nameTag = firstName ? `, ${firstName}` : "";

  // Turn 1 vague/broad reply -> mirror back what they said and ask AT MOST ONE
  // focused follow-up question (Question #2 of the two-question cap).
  if (userTurns === 1 && isVagueOnboardingFirstReply(latest)) {
    const provisionalFacts = extractSubstantiveFallbackFacts(cleanedMessages);
    let followUp: string;
    if (/^just getting started$/i.test(latest)) {
      followUp = `Got it${nameTag} — you're just getting started. What's the one thing you're hoping to get off the ground first?`;
    } else if (/^already building something$/i.test(latest)) {
      followUp = `Nice${nameTag} — sounds like you're already building something. What are you working on right now?`;
    } else if (/^mostly looking around$/i.test(latest)) {
      followUp = `Totally fair${nameTag} — you're mostly looking around for now. Is there one topic or question that caught your eye?`;
    } else if (/\b(grow|business|scale|money|revenue|clients?|sales?)\b/i.test(latest)) {
      const mirrored = reflectMemberAnswer(latest);
      followUp = mirrored
        ? `Got it${nameTag} — sounds like ${mirrored}. What kind of business or work are you doing right now?`
        : `Got it${nameTag} — what kind of business or project are you working on right now?`;
    } else {
      const mirrored = reflectMemberAnswer(latest);
      followUp = mirrored
        ? `Got it${nameTag} — sounds like ${mirrored}. What's the one win you'd love to make happen first?`
        : `Glad you're here${nameTag}. What are you hoping to work on or figure out first in ${input.communityName}?`;
    }

    return {
      reply: enforceOnboardingReplyQuestionCap(followUp, { allowQuestion: true }),
      ready_to_save: false,
      facts: provisionalFacts,
      starting_plan: startingPlan,
      intro_draft: null,
      used_fallback: true,
    };
  }

  // Concrete Turn 1 OR Turn 2+ (strict two-question cap) -> repeat back what
  // they shared, recommend one real starting point, and wrap up with zero `?`.
  const facts = extractSubstantiveFallbackFacts(cleanedMessages);
  const mirrorSource =
    facts[0]?.body ??
    [...cleanedMessages].reverse().find((msg) => reflectMemberAnswer(msg) !== null) ??
    "";
  const mirrored = reflectMemberAnswer(mirrorSource);

  const firstStepLine = topStep
    ? `A great first step here is ${topStep.title} (${topStep.detail}).`
    : `You're all set to jump into ${input.communityName}.`;

  const openingMirror = mirrored
    ? `Got it${nameTag} — sounds like ${mirrored}.`
    : `No rush at all${nameTag} — take it at your own pace.`;
  const closingNote =
    facts.length > 0
      ? "I've jotted down what I'll remember below, so tweak or remove anything before you go in."
      : "Whenever you're ready, head on in — I'm in the Guide tab anytime.";

  const reply = enforceOnboardingReplyQuestionCap(
    `${openingMirror} ${firstStepLine} ${closingNote}`,
    { allowQuestion: false },
  );

  const introDraft = buildFallbackIntroDraft({
    memberFirstName: firstName,
    introChannelName: input.introChannelName,
    introPostEnabled: input.introPostEnabled,
    facts,
    latest,
  });

  return {
    reply,
    ready_to_save: true,
    facts,
    starting_plan: startingPlan,
    intro_draft: introDraft,
    used_fallback: true,
  };
}

// Deterministic post-processor for live model responses: enforces the strict
// two-question cap, strips unanswerable wrap-up questions, ensures single-question
// follow-ups on Turn 1, and preserves useful facts/intro drafts on wrap-up.
export function finalizeOnboardingChatTurn(input: {
  parsed: {
    reply: string;
    ready_to_save: boolean;
    facts: OnboardingFactDraft[];
    intro_draft: string | null;
  };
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
  const userTurns = cleanedMessages.length;
  const readyToSave =
    userTurns >= MAX_ONBOARDING_USER_TURNS || input.parsed.ready_to_save;

  const facts =
    input.parsed.facts.length > 0
      ? input.parsed.facts
      : readyToSave
        ? extractSubstantiveFallbackFacts(cleanedMessages)
        : [];

  const combinedText = [
    ...cleanedMessages,
    ...facts.map((f) => f.body),
  ].join(" ");
  const startingPlan = rankStartingPlanFromText(combinedText, input.startingPoints);

  const fallback = buildFallbackOnboardingChatReply({
    memberFirstName: input.memberFirstName,
    communityName: input.communityName,
    userMessages: cleanedMessages,
    startingPoints: input.startingPoints,
    introChannelName: input.introChannelName,
    introPostEnabled: input.introPostEnabled,
  });

  const reply = enforceOnboardingReplyQuestionCap(input.parsed.reply, {
    allowQuestion: !readyToSave,
    fallbackClosing: fallback.reply,
  });

  const latest = cleanedMessages[cleanedMessages.length - 1] ?? "";
  const introDraft =
    readyToSave && input.introPostEnabled && input.introChannelName
      ? input.parsed.intro_draft ??
        buildFallbackIntroDraft({
          memberFirstName: input.memberFirstName,
          introChannelName: input.introChannelName,
          introPostEnabled: input.introPostEnabled,
          facts,
          latest,
        })
      : null;

  return {
    reply,
    ready_to_save: readyToSave,
    facts,
    starting_plan: startingPlan,
    intro_draft: introDraft,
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
  // Context-based retirement & honest returning-member handling:
  hasGuideContext?: boolean;
  hasCommunityParticipation?: boolean;
  isReturningMember?: boolean;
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
    // Once the Guide already knows this member (saved notes, memory, or prior
    // 1:1 Guide chat), onboarding's job is done across every tier.
    if (input.hasGuideContext) return "none";
    if (isConciergeEligible) {
      // Never ambush an already-visiting or already-participating member with a
      // surprise pop-up: offer one quiet, dismissible Home line instead.
      if (input.isReturningMember || input.hasCommunityParticipation) {
        return "skipped_prompt";
      }
      return "concierge_popup";
    }
    // On Free & Guide, any real community participation retires the inline
    // "Start here" card automatically.
    if (input.hasCommunityParticipation) return "none";
    return "inline_welcome";
  }
  if (input.status === "skipped") {
    if (input.dismissedAt || input.hasGuideContext) return "none";
    return isConciergeEligible ? "skipped_prompt" : "none";
  }
  if (input.status === "completed") {
    if (input.dismissedAt || !input.hasActivePlanSteps) return "none";
    return "active_plan";
  }
  return "none";
}

function cleanUrl(value: string | null | undefined): string | null {
  return value ? String(value).trim() || null : null;
}

export function buildCommunityOnboardingArrival(input: {
  show: boolean;
  mode?: MemberOnboardingDisplayMode;
  isPreview: boolean;
  isReturningMember?: boolean;
  tier: OnboardingTier;
  agentOn: boolean;
  status: MemberOnboardingStatus;
  activationSequence: number;
  communityName: string;
  communityAvatarUrl?: string | null;
  communityBannerUrl?: string | null;
  memberFirstName?: string | null;
  founderName?: string | null;
  founderAvatarUrl?: string | null;
  activeMemberCount: number;
  customWelcomeNote?: string | null;
  customLearningFocus?: string | null;
  oneLiner?: string | null;
  description?: string | null;
  stageOneGoal?: string | null;
  starterCourse?: OnboardingStarterCourse | null;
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
    introChannelName: input.introPostEnabled === false || input.introPosted ? null : input.introChannelName,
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

  const isReturningMember = Boolean(input.isReturningMember && !input.isPreview);

  const conciergeOpening = buildConciergeOpeningMessage({
    communityName,
    memberFirstName: firstName,
    founderName: input.founderName,
    customWelcomeNote: customNote,
    isReturningMember,
  });

  const conciergeQuickReplies =
    input.tier === "chief_of_staff" && input.agentOn
      ? buildConciergeQuickReplies()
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
    is_returning_member: isReturningMember,
    tier: input.tier,
    agent_on: input.agentOn,
    status: input.status,
    activation_sequence: Math.max(1, Number(input.activationSequence || 1)),
    community_name: communityName,
    community_avatar_url: cleanUrl(input.communityAvatarUrl),
    community_banner_url: cleanUrl(input.communityBannerUrl),
    member_first_name: firstName,
    founder_name: clipText(input.founderName, 80) || null,
    founder_avatar_url: cleanUrl(input.founderAvatarUrl),
    active_member_count: Math.max(1, Number(input.activeMemberCount || 1)),
    // Home already greets the member by name above ("Good morning, Neil."), so
    // never repeat their name here; returning zero-activity members see an
    // honest "Start here" heading rather than a Day-0 "Welcome to..." line.
    welcome_headline: isReturningMember
      ? "Start here"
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
