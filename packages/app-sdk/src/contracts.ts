export const CONNECTED_APP_MEMBER_SCOPES = [
  "member:read",
  "member:write",
  "guide:chat",
] as const;

export type MemberScope = (typeof CONNECTED_APP_MEMBER_SCOPES)[number];

export type AccessTier = {
  key: string;
  name: string;
};

export type MemberAccess = {
  allowed: boolean;
  tier: AccessTier | null;
  grants: string[];
};

export type OAuthUser = {
  id: string;
  email: string;
  email_verified: boolean;
  name: string | null;
  avatar_url: string | null;
};

export type IdentityGrant = {
  user: OAuthUser;
  access: MemberAccess;
};

export type MemberGrant = IdentityGrant & {
  member_token: string;
  token_type: "PolynetMember";
  expires_in: number;
  scope: string;
};

export type MemberMe = {
  user: {
    id: string;
    name: string | null;
    avatar_url: string | null;
  };
  community: {
    slug: string;
    name: string;
  };
  access: {
    allowed: true;
    tier: AccessTier | null;
    grants: string[];
  };
  scopes: MemberScope[];
  guide: {
    available: boolean;
    name: string;
  };
};

export type Page<T> = {
  items: T[];
  next_cursor: string | null;
  has_more: boolean;
};

export type MemberChangeKind =
  | "thread.created"
  | "thread.updated"
  | "thread.deleted"
  | "reply.created"
  | "reply.updated"
  | "reply.deleted"
  | "reaction.changed"
  | "channel.pinned"
  | "event.changed"
  | "pod.changed"
  | "course.changed";

export type MemberChangeObjectType =
  | "thread"
  | "reply"
  | "channel"
  | "event"
  | "pod"
  | "course";

export type MemberChange = {
  id: string;
  at_ms: number;
  kind: MemberChangeKind;
  object_type: MemberChangeObjectType;
  object_id: string;
  parent_id: string | null;
  channel_id: string | null;
};

export type MemberChangesPage = Page<MemberChange> & {
  reset_required: boolean;
};

export type MemberAuthor = {
  id: string;
  name: string;
  avatar_url: string | null;
  kind: "member" | "guide" | "system";
  is_self: boolean;
};

export type MemberReaction = {
  emoji: string;
  count: number;
  reacted: boolean;
};

export type PublicAppAdmissionPlan = {
  /** Stable tier key. Monthly and annual base offers share the key "member". */
  key: string;
  title: string;
  /** For a plain website linking to PolyNet. Use app.join for a signed-in return. */
  checkout_url: string;
  name: string;
  price: string;
  billing_period: "monthly" | "annual";
  label: string;
};

export type PublicAppAdmission = {
  entry: "open" | "approval" | "paid";
  selling: boolean;
  plans: PublicAppAdmissionPlan[];
  join_url: string;
};

export type MemberCharacter = {
  slug: string;
  name: string;
  role: string;
  bio: string | null;
  avatar_url: string | null;
  location: string | null;
};

export type MemberChannel = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  section: "shared" | "private";
  pod_slug: string | null;
  can_post: boolean;
  pinned_root_id: string | null;
  unread: boolean;
  latest_activity_at_ms: number | null;
};

export type MemberThread = {
  id: string;
  channel_id: string;
  channel_slug: string;
  author: MemberAuthor;
  text: string;
  preview: string;
  created_at_ms: number;
  updated_at_ms: number | null;
  via_ai: boolean;
  reply_count: number;
  can_reply: boolean;
  locked: boolean;
  reactions: MemberReaction[];
};

export type MemberReply = {
  id: string;
  thread_id: string;
  author: MemberAuthor;
  text: string;
  created_at_ms: number;
  updated_at_ms: number | null;
  via_ai: boolean;
  reactions: MemberReaction[];
};

export type ReactionResult = {
  target_type: "root" | "reply";
  target_id: string;
  reactions: MemberReaction[];
};

export type MarkReadResult = {
  advanced: boolean;
  seen_through_at_ms: number;
};

export type MemberCourse = {
  id: string;
  title: string;
  summary: string | null;
  cover_url: string | null;
  lesson_count: number;
  completed_count: number;
  next_lesson_id: string | null;
};

export type MemberLessonSummary = {
  id: string;
  course_id: string;
  title: string;
  order: number;
  done: boolean;
  has_video: boolean;
};

export type MemberLesson = {
  id: string;
  course_id: string;
  title: string;
  order: number;
  done: boolean;
  body_md: string;
  video_url: string | null;
  video_provider: "youtube" | "vimeo" | "loom" | "cloudflare" | "direct" | "other" | null;
  links: Array<{ label: string; url: string }>;
};

export type CourseProgressPage = Page<MemberLessonSummary> & {
  completed_count: number;
  lesson_count: number;
  next_lesson_id: string | null;
};

export type LessonProgressResult = {
  lesson_id: string;
  course_id: string;
  done: boolean;
  completed_count: number;
  lesson_count: number;
  next_lesson_id: string | null;
};

export type MemberPod = {
  slug: string;
  name: string;
  purpose: string;
  inside: boolean;
  admission: "request" | "paid" | "member";
  request_status: "pending" | "waitlist" | null;
};

export type PodJoinResult = {
  pod: MemberPod;
  status: "pending" | "waitlist" | "member";
};

export type MemberEventOccurrence = {
  event_id: string;
  title: string;
  description_md: string | null;
  starts_at: string;
  ends_at: string | null;
  timezone: string;
  pod_slug: string | null;
  provider: "polynet" | "external";
  external_url: string | null;
};

export type MemberRoomBlockedReason =
  | "not_polynet_room"
  | "plan_required"
  | "not_configured"
  | "too_early"
  | "ended"
  | "room_full"
  | "monthly_limit_reached";

export type MemberRoomStatus = {
  can_join_now: boolean;
  blocked_reason: MemberRoomBlockedReason | null;
  recording: boolean;
  transcription: boolean;
  call_visibility: "members" | "hosts_only";
};

export type MemberRoomJoin = {
  join_url: string;
  expires_at: string;
  role: "participant";
};

/**
 * Surface context sent to the Guide. Pass `location` plus at most ONE
 * member-visible resource target (`channel`, `thread_id`, `course_id`,
 * `lesson_id`, `pod_slug`, or `event_id`).
 */
export type AppSurfaceContext =
  | { location: string }
  | { location: string; channel: string }
  | { location: string; thread_id: string }
  | { location: string; course_id: string }
  | { location: string; lesson_id: string }
  | { location: string; pod_slug: string }
  | { location: string; event_id: string };

export type GuideMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  created_at: string;
};

export type GuideThread = Page<GuideMessage> & {
  active_turn_id: string | null;
  character?: string | null;
};

export type GuideTurnStatus =
  | "queued"
  | "running"
  | "waiting_for_approval"
  | "completed"
  | "failed"
  | "cancelled";

export type GuideTurn = {
  id: string;
  status: GuideTurnStatus;
  character?: string | null;
  message: GuideMessage | null;
  approval_id: string | null;
  error: { code: string; message: string } | null;
  poll_after_ms: number | null;
};

export type GuideApproval = {
  id: string;
  turn_id: string;
  kind: "post";
  question: string;
  text: string;
  destination: string;
  expires_at: string;
};

export type GuideAnswer = {
  id: string;
  turn_id: string;
  /** The decision on the card. Stream turn_id for the Guide's continuation. */
  status: "done" | "declined";
  line: string | null;
};

export type WaitForTurnOptions = RequestOptions & {
  timeoutMs?: number;
  pollIntervalsMs?: readonly number[];
  onPoll?: (turn: GuideTurn) => void;
};

export type GuideStreamEvent =
  | { event: "status"; id: string | null; data: { turn_id: string; status: string } }
  | { event: "delta"; id: string | null; data: { turn_id: string; delta: string } }
  | { event: "approval_required"; id: string | null; data: { turn_id: string; approval_id: string | null } }
  | { event: "done"; id: string | null; data: { turn_id: string } }
  | { event: "error"; id: string | null; data: { turn_id: string; code: string; message: string } };

export type StreamTurnOptions = WaitForTurnOptions & {
  onDelta?: (delta: string, fullText: string) => void;
  onEvent?: (event: GuideStreamEvent) => void;
  onApprovalRequired?: (approvalId: string | null) => void;
};

export type PolynetErrorPayload = {
  error?:
    | string
    | {
        code?: string;
        message?: string;
        request_id?: string;
        retry_after_ms?: number;
        admission_url?: string;
        blocked_reason?: string;
      };
};

export type RequestOptions = {
  signal?: AbortSignal;
};

export type ListOptions = RequestOptions & {
  cursor?: string;
  limit?: number;
};

export type ChannelListOptions = ListOptions & {
  section?: "shared" | "private";
};

export type EventListOptions = ListOptions & {
  from?: string;
  to?: string;
};

export type GuideThreadOptions = ListOptions & {
  character?: string;
};

export type WriteOptions = {
  idempotencyKey: string;
  signal?: AbortSignal;
};

export type AppConnectionInfo = {
  app_id: string;
};

export type AppDoctorPlan = {
  key: string;
  name: string;
  grants: string[];
  monthly_amount_base_units: number | null;
  currency: string;
};

export type ExternalCheckoutTerms = {
  tier: string;
  grants: string[];
  pod: string;
};

export type CheckoutCheck = {
  app_id: string;
  status: "clear" | "pending" | "held" | "unavailable";
};

export type CheckoutInfo = PublicAppAdmission & {
  status: "native" | "external" | "paused" | "none" | "app_approval";
  provider: "stripe_connect" | "external_stripe" | "whop" | null;
  paid_joins_closed: boolean;
  app_id?: string;
  approval_plan?: string;
  sync?: "provider" | "connected_app";
  whop_environment?: "sandbox" | "live" | null;
  external_plans?: Array<{
    key: string;
    status: "pending" | "unavailable" | "synced" | "check_required";
    last_success_ms?: number | null;
    external?: ExternalCheckoutTerms;
  }>;
};

export type AppDoctorReport = {
  ok: true;
  app_id: string;
  name: string;
  client_kind: "public" | "confidential";
  community: {
    slug: string;
    name: string;
    entry_policy: string;
  };
  app_url: string | null;
  redirect_urls: string[];
  webhook: {
    configured: boolean;
    url: string | null;
    last_delivery_status: "pending" | "delivered" | "failed" | null;
    last_delivery_at: string | null;
  };
  /** Existing entitlements. Only checkout.plans lists public native offers. */
  plans: AppDoctorPlan[];
  checkout: CheckoutInfo;
  checked_at: string;
};

export type AppDoctorTestEventResult = {
  ok: boolean;
  delivered: boolean;
  status: number | null;
  event_id: string | null;
  webhook_url: string | null;
  error?: string;
};

export type PolynetPurchaseAccess =
  | {
      source: "polynet";
      app_id: string;
      allowed: false;
      tier: null;
      grants: [];
    }
  | {
      source: "polynet";
      app_id: string;
      allowed: true;
      tier: AccessTier;
      grants: string[];
      member_id: string;
      period_end_ms: number;
      access_until_ms?: number;
      cancel_at_period_end: boolean;
    };

export type PolynetPurchaseResult = PolynetPurchaseAccess & {
  /** Authoritative end of the current access window (includes Polynet renewal grace when auto-renewing). */
  accessUntilMs: number | null;
  /** True when the purchase is allowed and holds the exact named grant. */
  hasGrant(grant: string): boolean;
};

export type AppSaleAttribution = {
  de_aid?: string;
  de_cid?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_content?: string;
  referrer_host?: string;
  referral_code?: string;
};

export type AppSaleRevenue = {
  amount_base_units: number;
  currency: string;
  currency_decimals?: number;
  billing_interval: "monthly" | "annual" | "one_time";
};

export type ReportAppSaleInput = {
  email: string;
  active: boolean;
  /** Original event time in Unix milliseconds. Preserve it when retrying. */
  occurred_at_ms?: number;
  tier?: string;
  external_ref?: string;
  attribution?: AppSaleAttribution;
  revenue?: AppSaleRevenue;
};

export type ReportAppSaleOutcome =
  | "ignored_stale"
  | "in"
  | "waiting_for_account"
  | "kept_out"
  | "ended"
  | "kept_by_other_access";

export type ReportAppSaleResult = {
  outcome: ReportAppSaleOutcome;
};
