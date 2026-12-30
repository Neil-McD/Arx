import {
  normalizeCreateCommunityIntentDraft,
  type CreateCommunityIntentDraft,
} from "./createCommunityIntent";

const AUTH_RESUME_STATE_STORAGE_KEY = "arx_auth_resume_state_v1";
const AUTH_RESUME_STATE_TTL_MS = 24 * 60 * 60 * 1000;

export type PendingAuthIntent =
  | {
      reason: "create_community";
      payload: { draft: CreateCommunityIntentDraft | null };
    }
  | {
      reason: "try_polynet_free";
      payload: Record<string, never>;
    };

export type PendingAuthIntentInput = PendingAuthIntent;

export type AuthResumeState = {
  v: 1;
  created_at_ms: number;
  // Bound at the sign-in handoff so a reload during setup can't hand a
  // founder's draft to the next person signing in on this browser.
  subject?: string;
  intent: PendingAuthIntent;
};

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function normalizePendingAuthIntent(
  reasonRaw: unknown,
  payloadRaw: unknown,
): PendingAuthIntent | null {
  if (typeof reasonRaw !== "string") return null;
  if (!payloadRaw || typeof payloadRaw !== "object") return null;

  const reason = reasonRaw;
  const payload = payloadRaw as Record<string, unknown>;

  if (reason === "create_community") {
    const draft =
      payload.draft === null || payload.draft === undefined
        ? null
        : normalizeCreateCommunityIntentDraft(payload.draft);
    if (payload.draft !== null && payload.draft !== undefined && !draft) return null;
    return { reason, payload: { draft } };
  }

  if (reason === "try_polynet_free") {
    return { reason, payload: {} };
  }

  return null;
}

function normalizeAuthResumeState(value: unknown, nowMs = Date.now()): AuthResumeState | null {
  const record = asObject(value);
  if (!record) return null;
  const createdAtMs = Number(record.created_at_ms ?? 0);
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) return null;
  if (nowMs - createdAtMs > AUTH_RESUME_STATE_TTL_MS) return null;

  const intentRecord = asObject(record.intent);
  const intent = intentRecord ? normalizePendingAuthIntent(intentRecord.reason, intentRecord.payload) : null;
  if (!intent) return null;

  return {
    v: 1,
    created_at_ms: createdAtMs,
    ...(typeof record.subject === "string" && record.subject ? { subject: record.subject } : {}),
    intent,
  };
}

export function parsePendingAuthIntentInput(input: unknown): PendingAuthIntentInput | null {
  const record = asObject(input);
  if (!record) return null;
  return normalizePendingAuthIntent(record.reason, record.payload);
}

export function readAuthResumeState(nowMs = Date.now()): AuthResumeState | null {
  try {
    const raw = localStorage.getItem(AUTH_RESUME_STATE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    const normalized = normalizeAuthResumeState(parsed, nowMs);
    if (normalized) return normalized;
    localStorage.removeItem(AUTH_RESUME_STATE_STORAGE_KEY);
    return null;
  } catch {
    return null;
  }
}

export function storeAuthResumeState(
  params: {
    intent: PendingAuthIntentInput | PendingAuthIntent;
  },
  nowMs = Date.now(),
): void {
  const intent = normalizePendingAuthIntent(params.intent.reason, params.intent.payload);
  if (!intent) return;
  try {
    const current = readAuthResumeState(nowMs);
    const createdAtMs = Math.max(nowMs, (current?.created_at_ms ?? 0) + 1);
    localStorage.setItem(
      AUTH_RESUME_STATE_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        created_at_ms: createdAtMs,
        intent,
      } satisfies AuthResumeState),
    );
  } catch {
    // ignore
  }
}

export function isCurrentAuthResumeState(
  expected: AuthResumeState,
  nowMs = Date.now(),
): boolean {
  const current = readAuthResumeState(nowMs);
  return current?.created_at_ms === expected.created_at_ms &&
    current.subject === expected.subject &&
    JSON.stringify(current.intent) === JSON.stringify(expected.intent);
}

export function claimCommunityCreation(expected: AuthResumeState, subject: string): AuthResumeState | null {
  if (!subject || expected.intent.reason !== "create_community" || !isCurrentAuthResumeState(expected)) return null;
  if (expected.subject) return expected.subject === subject ? expected : null;
  const claimed = { ...expected, subject };
  try {
    localStorage.setItem(AUTH_RESUME_STATE_STORAGE_KEY, JSON.stringify(claimed));
    return claimed;
  } catch {
    return null;
  }
}

export function consumeAuthResumeStateIfCurrent(
  expected: AuthResumeState,
  nowMs = Date.now(),
): boolean {
  if (!isCurrentAuthResumeState(expected, nowMs)) return false;
  try {
    localStorage.removeItem(AUTH_RESUME_STATE_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}
