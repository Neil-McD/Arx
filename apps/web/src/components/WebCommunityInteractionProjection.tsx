import { onChannelDescription } from "../v1/KitChannelRail";
import { askInApp } from "../../../../shared/inAppConfirm";
import { useStickyBottomScroll } from "../../../../shared/useStickyBottomScroll";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import {
  Users,
} from "lucide-react";
import { CommunityThreadHeader } from "./CommunityThreadHeader";
import { ThreadRepliesSkeleton } from "./WebLoadingSkeleton";
import { Icon, KitApp, usePhoneLayout } from "../v1/kit";
import { KitChannelFeed } from "../v1/KitChannelFeed";
import {
  EmojiPickerButton,
  ReactionSummary,
} from "./communityInteractionRowParts";
import type {
  CommunityInteractionReplyBundle,
  CommunityInteractionRootBundle,
} from "../../../../shared/cloudCommunityInteractionsGateway";
import { youTubeEmbedsInText } from "../../../../shared/linkEmbedUi";
import { pdfLinksInText } from "../../../../shared/messagePdf";
import { type CommunityChatMediaImage } from "../../../../shared/CommunityChatMediaGrid";
import type { CommunityAdmissionJoinRequest } from "./communityAdmissionTypes";
import type { MentionCandidate } from "./communityMentionAutocomplete";
import {
  WebCommunityChannelHeader,
  type WebCommunityChannelHeaderChannel,
} from "./WebCommunityChannelHeader";
import type { CloudCommunityMemberBillingHistory } from "../../../../shared/cloudCommunityAdminGateway";
import type {
  CommunityTypingPresenceBundle,
  CommunityPresenceSummary,
  CommunityActivityEvent,
  UserProfile,
} from "../../../../shared/communityTypes";
import { ChannelRosterPanel } from "./ChannelRosterPanel";
import type { CommunityAdmissionControl } from "./communityAdmissionTypes";
import {
  MOBILE_READING_MODE_POLICY,
  advanceMobileReadingMode,
  beginMobileReadingModeGesture,
  createMobileReadingModeState,
  forceMobileReadingMode as forceMobileReadingModeState,
  settleMobileReadingMode,
  suppressProgrammaticMobileScroll,
} from "./mobileReadingModePolicy";

export type WebCommunityInteractionProjectionProps = {
  peopleOpen?: boolean;
  onPeopleOpenChange?: (open: boolean) => void;
  admission?: CommunityAdmissionControl;
  activeCommunityName: string;
  activeChannel?: WebCommunityChannelHeaderChannel | null;
  canManageActiveChannel?: boolean;
  managingChannelId?: string | null;
  manageChannelError?: string | null;
  onClearManageChannelError?: () => void;
  onRenameChannel?: (channelId: string, name: string) => Promise<unknown>;
  onDeleteChannel?: (channel: WebCommunityChannelHeaderChannel) => Promise<boolean>;
  pinnedRoot?: CommunityInteractionRootBundle | null;
  selectedRoot?: CommunityInteractionRootBundle | null;
  isUpdatingPinnedRoot?: boolean;
  pinnedRootError?: string | null;
  canManagePinnedRoot?: boolean;
  // Owners, admins and moderators: Delete on anyone's post (the server decides).
  canModerateContent?: boolean;
  onSetPinnedRoot?: (rootId: string | null) => Promise<boolean> | boolean;
  roots: CommunityInteractionRootBundle[];
  activityEvents: CommunityActivityEvent[];
  selectedRootId: string | null;
  mobileThreadPage?: boolean;
  floatingComposers?: boolean;
  replies: CommunityInteractionReplyBundle[];
  isLoadingRoots: boolean;
  isLoadingReplies: boolean;
  error: string | null;
  errorActionLabel?: string;
  repliesError: string | null;
  onSelectRoot: (rootId: string) => void;
  onCloseDrawer: () => void;
  onStartRootReply?: (message: {
    id: string;
    sender_id: string;
    body: string;
    reply_author_label: string;
    mention_candidate: MentionCandidate;
    interaction_root_id: string;
    interaction_reply_id?: string | null;
  }) => void;
  mainComposer?: ReactNode;
  firstRootBodyExpansion?: {
    expanded: boolean;
    onToggle: () => void;
  };
  drawerComposer?: ReactNode;
  onRetryRoots: () => void;
  onRetryReplies: (rootId: string) => void;
  profilesByUserId: Record<string, UserProfile>;
  displayName: (userId: string) => string;
  getAvatarColor: (seed: string) => string;
  getInitials: (value: string) => string;
  formatChatTime: (value: string) => string;
  renderTextWithLinks: (text: string) => ReactNode;
  onToggleReaction?: (targetType: "root" | "reply", targetId: string, emoji: string) => void;
  currentUserId?: string | null;
  onEditMessage?: (targetType: "root" | "reply", targetId: string, text: string) => void;
  onDeleteMessage?: (targetType: "root" | "reply", targetId: string) => void;
  onOpenProfile?: (userId: string) => void;
  onMessageUser?: (userId: string) => void;
  profilePanel?: ReactNode;
  onCloseProfile?: () => void;
  onRetrySend?: (idempotencyKey: string) => void;
  onDiscardPending?: (idempotencyKey: string) => void;
  typingPresence?: CommunityTypingPresenceBundle;
  chatLastSeenAt?: number | null;
  rootChangeReason?: "initial" | "newer" | "older" | "reset";
  canLoadOlderRoots?: boolean;
  isLoadingOlderRoots?: boolean;
  onLoadOlderRoots?: () => void;
  canLoadOlderReplies?: boolean;
  isLoadingOlderReplies?: boolean;
  onLoadOlderReplies?: (rootId: string) => void;
  onCaughtUp?: () => void;
  onMobileReadingModeChange?: (active: boolean) => void;
  onOpenCommunityChatLightbox?: (images: CommunityChatMediaImage[], index: number) => void;
  presenceSummary?: CommunityPresenceSummary | null;
  isLoadingCommunityPresence?: boolean;
  communityId?: string | null;
  communityOwnerId?: string | null;
  canManageCommunityMembers?: boolean;
  canReviewCommunityJoinRequests?: boolean;
  communityJoinReviewMode?: "paid" | "free_auto" | "free_approval" | null;
  communityJoinRequests?: CommunityAdmissionJoinRequest[] | null;
  isLoadingCommunityJoinRequests?: boolean;
  communityJoinRequestsError?: string | null;
  decidingCommunityJoinRequestId?: string | null;
  onApproveCommunityJoinRequest?: (requestId: string) => Promise<void> | void;
  onDenyCommunityJoinRequest?: (requestId: string) => Promise<void> | void;
  canViewMemberPlanDetails?: boolean;
  isActiveCommunityOwner?: boolean;
  communityInitials?: (value: string) => string;
};

import {
  CommunityInteractionFeedList,
  EditForm,
  InteractionAttachments,
  InteractionBody,
  InteractionContent,
  MessageActions,
  PendingMessageStatus,
  ProfileHoverCard,
  TypingIndicator,
  actorLabel,
  agentBadgeLabel,
  bundleText,
  hostBadgeLabel,
  kindChipLabel,
  stripSharedAttachmentSummary,
} from "./communityInteractionFeed";
import { interactionMentionsViewer } from "../controllers/communityMentionAttention";
import { CommunityPinnedRootSurface } from "./CommunityPinnedRootSurface";

export function formatThreadReplyDividerLabel(
  loadedRepliesCount: number,
  rootReplyCount?: number | null,
): string {
  const total = Math.max(
    loadedRepliesCount,
    typeof rootReplyCount === "number" && Number.isFinite(rootReplyCount) ? rootReplyCount : 0,
  );
  return total === 1 ? "1 reply" : `${total} replies`;
}

export function resolveSelectedCommunityInteractionRoot(
  roots: CommunityInteractionRootBundle[],
  selectedRoot: CommunityInteractionRootBundle | null | undefined,
  pinnedRoot: CommunityInteractionRootBundle | null | undefined,
  selectedRootId: string | null,
): CommunityInteractionRootBundle | null {
  if (!selectedRootId) return null;
  return roots.find((bundle) => bundle.root.id === selectedRootId)
    ?? (selectedRoot?.root.id === selectedRootId ? selectedRoot : null)
    ?? (pinnedRoot?.root.id === selectedRootId ? pinnedRoot : null);
}

export function communityInteractionRootHasRichContent(
  bundle: CommunityInteractionRootBundle,
): boolean {
  const text = bundleText(bundle.content_blocks, bundle.root.content_summary);
  return bundle.attachments.length > 0
    || youTubeEmbedsInText(text).length > 0
    || pdfLinksInText(text).length > 0;
}

export function WebCommunityInteractionProjection(props: WebCommunityInteractionProjectionProps) {
  const hasChannelContext = Boolean(props.communityId && props.activeChannel);
  // The desktop layout at any window width; the phone layout draws its own feed.
  const isDesktopWidth = !usePhoneLayout();
  const peopleOpen = Boolean(props.peopleOpen && hasChannelContext);
  const closePeople = useCallback(() => {
    props.onPeopleOpenChange?.(false);
  }, [props.onPeopleOpenChange]);
  useEffect(() => {
    if (props.peopleOpen && (!hasChannelContext || props.selectedRootId || props.profilePanel)) props.onPeopleOpenChange?.(false);
  }, [props.peopleOpen, hasChannelContext, props.selectedRootId, props.profilePanel, props.onPeopleOpenChange]);
  const mainRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const drawerScrollRef = useRef<HTMLDivElement | null>(null);
  const drawerComposerRef = useRef<HTMLDivElement | null>(null);
  const isMainComposerFocusedRef = useRef(false);
  const mobileReadingModeStateRef = useRef(createMobileReadingModeState());
  const pendingMobileScrollFrameRef = useRef<number | null>(null);
  const mobileScrollSettleTimerRef = useRef<number | null>(null);
  const requestedOlderRootsRef = useRef(false);
  const seenReplyIds = useRef<Set<string>>(new Set());
  const repliesLoadedOnce = useRef(false);
  const [editing, setEditing] = useState<{ type: "root" | "reply"; id: string } | null>(null);
  const [editText, setEditText] = useState("");

  const publishMobileReadingMode = useCallback((active: boolean) => {
    props.onMobileReadingModeChange?.(active);
  }, [props.onMobileReadingModeChange]);

  const forceMobileReadingMode = useCallback((active: boolean) => {
    const result = forceMobileReadingModeState(
      mobileReadingModeStateRef.current,
      active,
      performance.now(),
    );
    mobileReadingModeStateRef.current = result.state;
    if (result.changed) publishMobileReadingMode(result.state.active);
  }, [publishMobileReadingMode]);

  const prepareProgrammaticMobileScroll = useCallback((
    durationMs: number,
    forceVisible = false,
  ) => {
    const result = suppressProgrammaticMobileScroll(
      mobileReadingModeStateRef.current,
      performance.now(),
      durationMs,
      forceVisible,
    );
    mobileReadingModeStateRef.current = result.state;
    if (result.changed) publishMobileReadingMode(result.state.active);
  }, [publishMobileReadingMode]);

  const startEdit = (type: "root" | "reply", id: string, body: string) => {
    setEditing({ type, id });
    setEditText(body);
  };
  const cancelEdit = () => setEditing(null);
  const saveEdit = () => {
    if (!editing) return;
    const text = editText.trim();
    if (text) props.onEditMessage?.(editing.type, editing.id, text);
    setEditing(null);
  };

  const selectedRoot = resolveSelectedCommunityInteractionRoot(
    props.roots,
    props.selectedRoot,
    props.pinnedRoot,
    props.selectedRootId,
  );

  const channelScopeKey = `${props.communityId ?? ""}:${props.activeChannel?.id ?? "default"}`;
  const lastRootBundle = props.roots[props.roots.length - 1] ?? null;
  const firstRootId = props.roots[0]?.root.id ?? "";
  const channelTailKey = `${props.roots.length}:${lastRootBundle?.root.id ?? ""}:${lastRootBundle?.root.edited_at ?? ""}`;
  const lastRootIsOwn = Boolean(
    props.currentUserId &&
    lastRootBundle?.root.actor_user_id &&
    lastRootBundle.root.actor_user_id === props.currentUserId,
  );
  const channelScrollCaptureRef = useRef<(() => void) | null>(null);
  const handleChannelNearTop = useCallback(() => {
    if (!props.canLoadOlderRoots || props.isLoadingOlderRoots || requestedOlderRootsRef.current) return;
    requestedOlderRootsRef.current = true;
    channelScrollCaptureRef.current?.();
    props.onLoadOlderRoots?.();
  }, [props.canLoadOlderRoots, props.isLoadingOlderRoots, props.onLoadOlderRoots]);

  const channelScroll = useStickyBottomScroll({
    scrollRef,
    composerRef,
    scopeKey: channelScopeKey,
    tailKey: channelTailKey,
    enabled: !props.isLoadingRoots && props.rootChangeReason !== "reset",
    ownTail: lastRootIsOwn,
    isPrepending: Boolean(props.isLoadingOlderRoots) || props.rootChangeReason === "older",
    nearBottomThresholdPx: 120,
    nearTopThresholdPx: 180,
    onBeforeProgrammaticScroll: (mode) => {
      prepareProgrammaticMobileScroll(
        mode === "smooth"
          ? MOBILE_READING_MODE_POLICY.smoothProgrammaticScrollLockMs
          : MOBILE_READING_MODE_POLICY.instantProgrammaticScrollLockMs,
        true,
      );
    },
    onReachBottom: () => {
      props.onCaughtUp?.();
    },
    onNearTop: handleChannelNearTop,
  });
  channelScrollCaptureRef.current = channelScroll.captureScrollAnchor;

  const previousFirstRootRef = useRef<{ scopeKey: string; firstId: string }>({
    scopeKey: channelScopeKey,
    firstId: firstRootId,
  });
  useLayoutEffect(() => {
    const prev = previousFirstRootRef.current;
    previousFirstRootRef.current = { scopeKey: channelScopeKey, firstId: firstRootId };
    if (
      props.rootChangeReason === "older" &&
      prev.scopeKey === channelScopeKey &&
      prev.firstId &&
      firstRootId &&
      prev.firstId !== firstRootId
    ) {
      channelScroll.restoreScrollAnchor();
    }
  }, [channelScopeKey, channelScroll, firstRootId, props.rootChangeReason]);

  const scrollToLatest = () => {
    channelScroll.jumpToLatest("smooth");
  };

  const processMobileReadingScroll = () => {
    pendingMobileScrollFrameRef.current = null;
    if (!props.onMobileReadingModeChange) return;
    const el = scrollRef.current;
    if (!el) return;
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const result = advanceMobileReadingMode(mobileReadingModeStateRef.current, {
      scrollTop: el.scrollTop,
      maxScrollTop,
      nowMs: performance.now(),
      composerFocused: isMainComposerFocusedRef.current,
    });
    mobileReadingModeStateRef.current = result.state;
    if (result.changed) publishMobileReadingMode(result.state.active);
  };

  const handleFeedScroll = () => {
    if (!props.onMobileReadingModeChange) return;
    if (mobileScrollSettleTimerRef.current !== null) {
      window.clearTimeout(mobileScrollSettleTimerRef.current);
    }
    mobileScrollSettleTimerRef.current = window.setTimeout(() => {
      mobileScrollSettleTimerRef.current = null;
      const el = scrollRef.current;
      if (!el) return;
      const result = settleMobileReadingMode(mobileReadingModeStateRef.current, {
        scrollTop: el.scrollTop,
        maxScrollTop: Math.max(0, el.scrollHeight - el.clientHeight),
        nowMs: performance.now(),
        composerFocused: isMainComposerFocusedRef.current,
      });
      mobileReadingModeStateRef.current = result.state;
      if (result.changed) publishMobileReadingMode(result.state.active);
    }, MOBILE_READING_MODE_POLICY.scrollSettleMs);
    if (pendingMobileScrollFrameRef.current !== null) return;
    pendingMobileScrollFrameRef.current = requestAnimationFrame(processMobileReadingScroll);
  };

  const handleFeedTouchStart = () => {
    if (!props.onMobileReadingModeChange) return;
    const el = scrollRef.current;
    if (!el) return;
    if (mobileScrollSettleTimerRef.current !== null) {
      window.clearTimeout(mobileScrollSettleTimerRef.current);
      mobileScrollSettleTimerRef.current = null;
    }
    mobileReadingModeStateRef.current = beginMobileReadingModeGesture(
      mobileReadingModeStateRef.current,
      el.scrollTop,
      Math.max(0, el.scrollHeight - el.clientHeight),
      performance.now(),
    );
  };

  useEffect(() => {
    if (!props.isLoadingOlderRoots) requestedOlderRootsRef.current = false;
  }, [props.isLoadingOlderRoots]);

  useEffect(() => {
    if (props.onMobileReadingModeChange) return;
    mobileReadingModeStateRef.current = createMobileReadingModeState();
  }, [props.onMobileReadingModeChange]);

  useEffect(() => () => {
    if (pendingMobileScrollFrameRef.current !== null) {
      cancelAnimationFrame(pendingMobileScrollFrameRef.current);
      pendingMobileScrollFrameRef.current = null;
    }
    if (mobileScrollSettleTimerRef.current !== null) {
      window.clearTimeout(mobileScrollSettleTimerRef.current);
      mobileScrollSettleTimerRef.current = null;
    }
    props.onMobileReadingModeChange?.(false);
  }, [props.onMobileReadingModeChange]);

  useLayoutEffect(() => {
    const main = mainRef.current;
    const composer = composerRef.current;
    if (!main || !composer) {
      main?.style.removeProperty("--mobile-community-composer-height");
      main?.style.removeProperty("--chat-composer-height");
      return;
    }

    const syncComposerHeight = () => {
      const heightPx = `${Math.ceil(composer.getBoundingClientRect().height)}px`;
      main.style.setProperty("--mobile-community-composer-height", heightPx);
      main.style.setProperty("--chat-composer-height", heightPx);
    };
    syncComposerHeight();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncComposerHeight);
    observer.observe(composer);
    return () => {
      observer.disconnect();
      main.style.removeProperty("--mobile-community-composer-height");
      main.style.removeProperty("--chat-composer-height");
    };
  }, [props.floatingComposers, props.mainComposer]);

  useLayoutEffect(() => {
    const composer = drawerComposerRef.current;
    const surface = composer?.parentElement ?? null;
    if (!composer || !surface) return;
    const syncDrawerComposerHeight = () => {
      const heightPx = `${Math.ceil(composer.getBoundingClientRect().height)}px`;
      surface.style.setProperty("--chat-composer-height", heightPx);
    };
    syncDrawerComposerHeight();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncDrawerComposerHeight);
    observer.observe(composer);
    return () => {
      observer.disconnect();
      surface.style.removeProperty("--chat-composer-height");
    };
  }, [props.drawerComposer, selectedRoot?.root.id]);

  const firstDrawerReplyId = props.replies[0]?.reply.id ?? "";
  const lastDrawerReply = props.replies[props.replies.length - 1] ?? null;
  const requestedOlderRepliesRef = useRef(false);
  const drawerScrollCaptureRef = useRef<(() => void) | null>(null);
  const handleDrawerNearTop = useCallback(() => {
    const rootId = selectedRoot?.root.id ?? null;
    if (
      !rootId ||
      !props.canLoadOlderReplies ||
      props.isLoadingOlderReplies ||
      requestedOlderRepliesRef.current ||
      !props.onLoadOlderReplies
    ) {
      return;
    }
    requestedOlderRepliesRef.current = true;
    drawerScrollCaptureRef.current?.();
    props.onLoadOlderReplies(rootId);
  }, [
    props.canLoadOlderReplies,
    props.isLoadingOlderReplies,
    props.onLoadOlderReplies,
    selectedRoot?.root.id,
  ]);
  const drawerScroll = useStickyBottomScroll({
    scrollRef: drawerScrollRef,
    composerRef: drawerComposerRef,
    scopeKey: selectedRoot?.root.id ?? null,
    tailKey: `${props.replies.length}:${lastDrawerReply?.reply.id ?? ""}:${lastDrawerReply?.reply.edited_at ?? ""}`,
    enabled: Boolean(selectedRoot),
    isPrepending: Boolean(props.isLoadingOlderReplies),
    ownTail: Boolean(
      props.currentUserId &&
      lastDrawerReply?.reply.actor_user_id &&
      lastDrawerReply.reply.actor_user_id === props.currentUserId,
    ),
    onNearTop: handleDrawerNearTop,
  });
  drawerScrollCaptureRef.current = drawerScroll.captureScrollAnchor;

  useEffect(() => {
    if (!props.isLoadingOlderReplies) requestedOlderRepliesRef.current = false;
  }, [props.isLoadingOlderReplies]);

  const previousFirstReplyRef = useRef<{ rootId: string | null; firstId: string }>({
    rootId: selectedRoot?.root.id ?? null,
    firstId: firstDrawerReplyId,
  });
  useLayoutEffect(() => {
    const rootId = selectedRoot?.root.id ?? null;
    const prev = previousFirstReplyRef.current;
    previousFirstReplyRef.current = { rootId, firstId: firstDrawerReplyId };
    if (
      rootId &&
      prev.rootId === rootId &&
      prev.firstId &&
      firstDrawerReplyId &&
      prev.firstId !== firstDrawerReplyId
    ) {
      drawerScroll.restoreScrollAnchor();
    }
  }, [drawerScroll, firstDrawerReplyId, selectedRoot?.root.id]);

  const activityWindowSignature = useMemo(
    () => props.activityEvents.map((event) => event.id).join("|"),
    [props.activityEvents],
  );

  // Silent member_joined arrivals follow the bottom only when already pinned there;
  // they never pop the "New messages" pill while the reader is scrolled up.
  useLayoutEffect(() => {
    if (!activityWindowSignature) return;
    if (channelScroll.isPinnedRef.current) {
      channelScroll.snapToBottom("instant");
    }
  }, [activityWindowSignature, channelScroll]);

  // Reset reply animation tracking on thread switch so a thread's initial replies don't animate.
  useEffect(() => {
    repliesLoadedOnce.current = false;
    seenReplyIds.current = new Set();
  }, [props.selectedRootId]);

  useEffect(() => {
    for (const bundle of props.replies) seenReplyIds.current.add(bundle.reply.id);
    repliesLoadedOnce.current = true;
  }, [props.replies]);
  const selectedRootLabel = selectedRoot
    ? actorLabel(selectedRoot.root, props.displayName, props.activeCommunityName)
    : "";
  const selectedRootText = selectedRoot
    ? stripSharedAttachmentSummary(
        bundleText(selectedRoot.content_blocks, selectedRoot.root.content_summary),
        selectedRoot.attachments.length > 0,
      )
    : "";
  const selectedRootChip = selectedRoot ? kindChipLabel(selectedRoot.root.kind) : null;
  const selectedRootBadge = selectedRoot ? agentBadgeLabel(selectedRoot.root.actor_type) : null;
  const isMobileThreadPage = Boolean(props.mobileThreadPage && selectedRoot && !props.profilePanel);
  const ThreadSurface = isMobileThreadPage ? "section" : "aside";
  const hasDetailPanel = Boolean(selectedRoot || props.profilePanel);
  const kitFeed = isDesktopWidth && !props.mobileThreadPage;
  // The right column is for something you picked (Neil, Nov 14: question
  // every requirement). An ordinary channel has nothing picked, so the feed
  // takes the room; a thread still opens there, and a pod's room keeps its
  // column (its call, its people, its requests).
  // Since Nov 15 a channel with something to show there (a pinned post, or
  // what the channel is for) has the column too; one with neither still
  // gives the feed the room.
  const [describedNow, setDescribedNow] = useState<{ channelId: string; description: string } | null>(null);
  useEffect(() => onChannelDescription(setDescribedNow), []);
  const channelDescription = (describedNow && describedNow.channelId === props.activeChannel?.id ? describedNow.description : props.activeChannel?.description ?? "").trim();
  // An ordinary channel's pin is shown in its right column (a pod's column has
  // no pin, so a pod's room keeps it in the feed).
  const pinLivesInPanel = Boolean(props.pinnedRoot) && props.activeChannel?.access_mode !== "restricted";
  // Decided from the channel's own record, which the page has before it draws,
  // so the column is there from the first frame instead of appearing when the
  // pinned post arrives and squeezing the feed.
  const hasPin = Boolean(props.pinnedRoot || props.activeChannel?.has_pinned_root);
  const openChannelNoColumn = props.activeChannel?.access_mode !== "restricted" && !hasPin && !channelDescription;
  const buildMentionContext = (mentions: CommunityInteractionRootBundle["mentions"] | undefined) => ({
    mentions: mentions ?? [],
    displayName: props.displayName,
    profilesByUserId: props.profilesByUserId,
    currentUserId: props.currentUserId,
    onOpenProfile: props.onOpenProfile,
    onMessageUser: props.onMessageUser,
    getAvatarColor: props.getAvatarColor,
    getInitials: props.getInitials,
    communityAgentDisplayName: props.activeCommunityName,
  });
  const buildActorHoverCard = (
    actorUserId: string | null | undefined,
    actorAgentKey: string | null | undefined,
    fallbackId: string,
    label: string,
  ) => ({
    userId: actorUserId ?? null,
    label,
    seed: actorUserId ?? actorAgentKey ?? fallbackId,
    profile: actorUserId ? props.profilesByUserId[actorUserId] ?? null : null,
    getAvatarColor: props.getAvatarColor,
    getInitials: props.getInitials,
    currentUserId: props.currentUserId,
    onOpenProfile: props.onOpenProfile,
    onMessageUser: props.onMessageUser,
  });
  const selectedRootHoverCard = selectedRoot
    ? buildActorHoverCard(selectedRoot.root.actor_user_id, selectedRoot.root.actor_agent_key, selectedRoot.root.id, selectedRootLabel)
    : null;
  const renderTyping = (rootId: string | null) => (
    <TypingIndicator
      users={(props.typingPresence?.users ?? []).filter((user) =>
        user.user_id !== props.currentUserId && (rootId ? user.root_id === rootId : !user.root_id),
      )}
      countCapped={Boolean(props.typingPresence?.total_count_capped)}
      displayName={props.displayName}
      getAvatarColor={props.getAvatarColor}
      getInitials={props.getInitials}
    />
  );

  return (
    <>
    <div className={`community-interaction-projection${hasDetailPanel ? " has-drawer" : hasChannelContext ? ` has-channel-context${openChannelNoColumn ? " is-open-channel" : ""}` : ""}${isMobileThreadPage ? " mobile-thread-page-open" : ""}${peopleOpen && !hasDetailPanel ? " people-panel-open" : ""}${pinLivesInPanel ? " pin-in-panel" : ""}`}>
      <div className="community-interaction-main" ref={mainRef}>
        {props.activeChannel ? (
          <WebCommunityChannelHeader
            trailingAction={!hasDetailPanel && props.communityId ? <button
              type="button"
              className="community-channel-header-menu-trigger channel-people-trigger"
              aria-label="Show channel people and agents" aria-expanded={peopleOpen}
              onClick={() => props.onPeopleOpenChange?.(true)}
            ><Users size={18} aria-hidden="true" /></button> : null}
            channel={props.activeChannel}
            canManage={Boolean(props.canManageActiveChannel)}
            managingChannelId={props.managingChannelId}
            manageChannelError={props.manageChannelError}
            clearManageChannelError={props.onClearManageChannelError}
            onRenameChannel={props.onRenameChannel}
            onDeleteChannel={props.onDeleteChannel}
          />
        ) : (
          // Layout before data: the header's row is held until the channel's
          // record arrives, so the feed under it doesn't move down.
          <header className="community-channel-header" aria-hidden="true" />
        )}
        {props.pinnedRoot ? (
          <CommunityPinnedRootSurface
            hasRichContent={communityInteractionRootHasRichContent(props.pinnedRoot)}
            selected={props.pinnedRoot.root.id === props.selectedRootId}
            canUnpin={Boolean(props.canManagePinnedRoot && props.onSetPinnedRoot)}
            isUnpinning={Boolean(props.isUpdatingPinnedRoot)}
            onUnpin={() => void props.onSetPinnedRoot?.(null)}
            onOpen={() => props.onSelectRoot(props.pinnedRoot!.root.id)}
            openLabel={`View full pinned post by ${actorLabel(
              props.pinnedRoot.root,
              props.displayName,
              props.activeCommunityName,
            )}`}
          >
            <CommunityInteractionFeedList
              {...props}
              key={props.pinnedRoot.root.id}
              roots={[props.pinnedRoot]}
              activityEvents={[]}
              selectedRootId={null}
              chatLastSeenAt={null}
              error={null}
              isLoadingRoots={false}
              firstRootBodyExpansion={undefined}
              canManagePinnedRoot={false}
              onSetPinnedRoot={undefined}
              onEditMessage={undefined}
              onDeleteMessage={undefined}
              showDayDividers={false}
              editing={null}
              editText={editText}
              onStartEdit={startEdit}
              onEditTextChange={setEditText}
              onSaveEdit={saveEdit}
              onCancelEdit={cancelEdit}
            />
          </CommunityPinnedRootSurface>
        ) : null}
        {props.pinnedRootError ? (
          <div className="community-channel-pinned-root-error" role="status">
            {props.pinnedRootError}
          </div>
        ) : null}
        <div
          className="community-interaction-feed-scroll"
          ref={scrollRef}
          onScroll={handleFeedScroll}
          onTouchStart={handleFeedTouchStart}
        >
          {props.isLoadingOlderRoots ? (
            <div className="community-interaction-older-status" role="status">
              Loading older messages…
            </div>
          ) : null}
          {kitFeed ? (
            // Design system v1 on desktop: the mock's feed, from the kit.
            <KitApp view="wins" part="flow" className="kit-channel-feed-part">
              <KitChannelFeed
                {...props}
                editing={editing}
                editText={editText}
                onStartEdit={startEdit}
                onEditTextChange={setEditText}
                onSaveEdit={saveEdit}
                onCancelEdit={cancelEdit}
              />
            </KitApp>
          ) : (
            <CommunityInteractionFeedList
              {...props}
              editing={editing}
              editText={editText}
              onStartEdit={startEdit}
              onEditTextChange={setEditText}
              onSaveEdit={saveEdit}
              onCancelEdit={cancelEdit}
            />
          )}
        </div>
        {channelScroll.showJumpToLatest ? (
          <button type="button" className="community-interaction-jump-latest" onClick={scrollToLatest}>
            <span aria-hidden="true">↓</span> New messages
          </button>
        ) : null}
        {!props.floatingComposers ? renderTyping(null) : null}
        {props.mainComposer ? (
          <div
            className="community-interaction-main-composer"
            ref={composerRef}
            onFocusCapture={() => {
              isMainComposerFocusedRef.current = true;
              forceMobileReadingMode(false);
            }}
            onBlurCapture={(event) => {
              const nextTarget = event.relatedTarget;
              if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
              isMainComposerFocusedRef.current = false;
            }}
          >
            {props.floatingComposers ? renderTyping(null) : null}
            {props.mainComposer}
          </div>
        ) : null}
      </div>

      {props.profilePanel ? (
        <aside className="community-interaction-drawer" aria-label="Profile">
          <CommunityThreadHeader
            title="Profile"
            closeLabel="Close profile"
            onClose={() => props.onCloseProfile?.()}
          />
          <div className="community-interaction-drawer-scroll">{props.profilePanel}</div>
        </aside>
      ) : selectedRoot ? (
        <ThreadSurface
          className={`community-interaction-drawer community-interaction-thread-drawer${isMobileThreadPage ? " community-interaction-thread-page" : ""}`}
          aria-label={isMobileThreadPage ? "Thread" : "Thread replies"}
          onKeyDown={(event) => {
            // Esc closes the thread, unless something inside (a menu, the
            // mention picker) already used the key.
            if (event.key !== "Escape" || event.defaultPrevented || isMobileThreadPage) return;
            // An open picker or menu in the thread (emoji, mentions) closes
            // itself on Esc from its own listener; this press belongs to it.
            if (event.currentTarget.querySelector('[aria-expanded="true"]')) return;
            event.preventDefault();
            props.onCloseDrawer();
          }}
        >
          {!isMobileThreadPage ? (
            <CommunityThreadHeader channelName={props.activeChannel?.name} onClose={props.onCloseDrawer} />
          ) : null}
          <div className="community-interaction-drawer-scroll" ref={drawerScrollRef}>
            <div className="community-interaction-drawer-root">
              <div className="community-interaction-thread-anchor" data-actor-type={selectedRoot.root.actor_type}>
                {selectedRoot.root.actor_type === "community_agent" ? (
                  <span className="community-interaction-guide-avatar" aria-hidden="true"><Icon name="spark" /></span>
                ) : (
                  <ProfileHoverCard {...selectedRootHoverCard!} />
                )}
                <div className="community-interaction-thread-anchor-content">
                  <div className="community-interaction-meta-row">
                    <ProfileHoverCard {...selectedRootHoverCard!} triggerClassName="community-interaction-author-trigger">
                      <span className="community-interaction-author">{selectedRootLabel}</span>
                    </ProfileHoverCard>
                    {selectedRootBadge ? (
                      <span className="community-interaction-badge">{selectedRootBadge}</span>
                    ) : null}
                    {hostBadgeLabel(selectedRoot.root, props.communityOwnerId) ? (
                      <span className="community-interaction-badge is-host">host</span>
                    ) : null}
                    {selectedRootChip ? (
                      <span className="community-interaction-kind">{selectedRootChip}</span>
                    ) : null}
                    <span>{props.formatChatTime(selectedRoot.root.created_at)}</span>
                  </div>
                  {selectedRoot.root.title ? (
                    <div className="community-interaction-title">{selectedRoot.root.title}</div>
                  ) : null}
                  <InteractionContent
                    fromGuide={selectedRoot.root.actor_type === "community_agent"}
                    text={selectedRootText}
                    renderTextWithLinks={props.renderTextWithLinks}
                    mentionContext={buildMentionContext(selectedRoot.mentions)}
                    afterBody={(
                      <InteractionAttachments
                        attachments={selectedRoot.attachments}
                        onOpenImage={props.onOpenCommunityChatLightbox}
                      />
                    )}
                  />
                  <div className="community-interaction-thread-anchor-actions">
                    <ReactionSummary
                      rows={selectedRoot.root.reaction_summary}
                      viewerEmojis={selectedRoot.root.viewer_emojis}
                      onToggle={(emoji) => props.onToggleReaction?.("root", selectedRoot.root.id, emoji)}
                    />
                    <EmojiPickerButton
                      className="community-interaction-reaction-add"
                      label="Add reaction"
                      onPick={(emoji) => props.onToggleReaction?.("root", selectedRoot.root.id, emoji)}
                    />
                  </div>
                </div>
              </div>
            </div>
            {props.repliesError ? (
              <div className="community-interaction-state" role="alert">
                <div>{props.repliesError}</div>
                <button type="button" onClick={() => props.onRetryReplies(selectedRoot.root.id)}>Retry</button>
              </div>
            ) : props.isLoadingReplies && props.replies.length === 0 ? (
              <ThreadRepliesSkeleton />
            ) : props.replies.length === 0 ? (
              <div className="community-interaction-drawer-empty">No replies yet.</div>
            ) : (
              <div className="community-interaction-reply-list">
                {props.isLoadingOlderReplies ? (
                  <div className="community-interaction-older-status" role="status">
                    Loading older replies…
                  </div>
                ) : null}
                {/* The post above, its replies below: a centred count on a hairline
                    that fades out both ways, like the line under every page title. */}
                <div className="community-interaction-thread-divider" role="separator">
                  <span>{formatThreadReplyDividerLabel(props.replies.length, selectedRoot.root.reply_count)}</span>
                </div>
                {props.replies.map((bundle, replyIndex) => {
                  const reply = bundle.reply;
                  const previousReply = replyIndex > 0 ? props.replies[replyIndex - 1]?.reply ?? null : null;
                  const prevMs = previousReply ? Date.parse(previousReply.created_at) : Number.NaN;
                  const currMs = Date.parse(reply.created_at);
                  const isContinuationReply = Boolean(
                    previousReply &&
                    previousReply.actor_type === reply.actor_type &&
                    (previousReply.actor_user_id ?? null) === (reply.actor_user_id ?? null) &&
                    (previousReply.actor_agent_key ?? null) === (reply.actor_agent_key ?? null) &&
                    Number.isFinite(prevMs) &&
                    Number.isFinite(currMs) &&
                    currMs - prevMs <= 5 * 60 * 1000 &&
                    new Date(prevMs).toDateString() === new Date(currMs).toDateString(),
                  );
                  const label = actorLabel(reply, props.displayName, props.activeCommunityName);
                  const profile = reply.actor_user_id ? props.profilesByUserId[reply.actor_user_id] ?? null : null;
                  const body = stripSharedAttachmentSummary(
                    bundleText(bundle.content_blocks, reply.content_summary),
                    bundle.attachments.length > 0,
                  );
                  const badge = agentBadgeLabel(reply.actor_type);
                  const normalizedHandle = String(profile?.handle ?? "").trim().replace(/^@+/, "");
                  const replyMentionCandidate: MentionCandidate | null =
                    reply.actor_type === "community_agent"
                      ? {
                          userId: "community_agent",
                          displayName: props.activeCommunityName,
                          handle: null,
                          avatarUrl: null,
                          kind: "community_agent",
                        }
                      : reply.actor_user_id && normalizedHandle
                        ? {
                            userId: reply.actor_user_id,
                            displayName: label,
                            handle: normalizedHandle,
                            avatarUrl: profile?.avatar_url ?? null,
                            kind: "user",
                          }
                        : null;
                  const isOwnReply = Boolean(
                    props.currentUserId && reply.actor_user_id && reply.actor_user_id === props.currentUserId,
                  );
                  const isEditingReply = editing?.type === "reply" && editing.id === reply.id;
                  const isNewReply = repliesLoadedOnce.current && !seenReplyIds.current.has(reply.id);
                  const replyHoverCard = buildActorHoverCard(reply.actor_user_id, reply.actor_agent_key, reply.id, label);
                  return (
                    <div key={reply.id} data-actor-type={reply.actor_type} className={`community-interaction-reply${isContinuationReply ? " is-cont" : ""}${isNewReply ? " is-new" : ""}${interactionMentionsViewer(bundle.mentions, props.currentUserId, reply.actor_user_id) ? " is-self-mentioned" : ""}${bundle.pending ? ` is-pending is-pending-${bundle.pending}` : ""}`}>
                      {bundle.pending ? null : (
                        <MessageActions
                          onReact={(emoji) => props.onToggleReaction?.("reply", reply.id, emoji)}
                          onReply={replyMentionCandidate && props.onStartRootReply
                            ? () => props.onStartRootReply?.({
                                id: reply.id,
                                sender_id: reply.actor_user_id ?? "community_agent",
                                body,
                                reply_author_label: replyMentionCandidate.displayName,
                                mention_candidate: replyMentionCandidate,
                                interaction_root_id: reply.root_id,
                                interaction_reply_id: reply.id,
                              })
                            : undefined}
                          replyLabel="Reply to this message"
                          onEdit={
                            isOwnReply && props.onEditMessage
                              ? () => startEdit("reply", reply.id, body)
                              : undefined
                          }
                          onDelete={
                            (isOwnReply || props.canModerateContent) && props.onDeleteMessage
                              ? () => {
                                  void askInApp({ message: isOwnReply ? "Delete this reply?" : "Remove this reply for everyone?", yes: isOwnReply ? "Delete" : "Remove", no: "Keep", danger: true })
                                    .then((yes) => { if (yes) props.onDeleteMessage?.("reply", reply.id); });
                                }
                              : undefined
                          }
                        />
                      )}
                      {isContinuationReply ? (
                        <span className="community-interaction-reply-cont-time" title={props.formatChatTime(reply.created_at)}>
                          {props.formatChatTime(reply.created_at)}
                        </span>
                      ) : reply.actor_type === "community_agent" ? (
                        <span className="community-interaction-guide-avatar" aria-hidden="true"><Icon name="spark" /></span>
                      ) : (
                        <ProfileHoverCard {...replyHoverCard} />
                      )}
                      <div className="community-interaction-reply-content">
                        {!isContinuationReply ? (
                          <div className="community-interaction-meta-row">
                            <ProfileHoverCard {...replyHoverCard} triggerClassName="community-interaction-author-trigger">
                              <span className="community-interaction-author">{label}</span>
                            </ProfileHoverCard>
                            {badge ? <span className="community-interaction-badge">{badge}</span> : null}
                            {hostBadgeLabel(reply, props.communityOwnerId) ? (
                              <span className="community-interaction-badge is-host">host</span>
                            ) : null}
                            <span>{props.formatChatTime(reply.created_at)}</span>
                          </div>
                        ) : null}
                        {isEditingReply ? (
                          <EditForm
                            value={editText}
                            onChange={setEditText}
                            onSave={saveEdit}
                            onCancel={cancelEdit}
                          />
                        ) : (
                          <>
                            <InteractionContent
                              fromGuide={reply.actor_type === "community_agent"}
                              text={body}
                              renderTextWithLinks={props.renderTextWithLinks}
                              mentionContext={buildMentionContext(bundle.mentions)}
                              afterBody={(
                                <InteractionAttachments
                                  attachments={bundle.attachments}
                                  onOpenImage={props.onOpenCommunityChatLightbox}
                                />
                              )}
                            />
                            {reply.edited_at ? (
                              <span className="community-interaction-edited">(edited)</span>
                            ) : null}
                            {reply.via_ai ? (
                              <span className="community-interaction-edited" title="Posted through their own AI">via AI</span>
                            ) : null}
                          </>
                        )}
                        {bundle.pending ? (
                          <PendingMessageStatus
                            pending={bundle.pending}
                            idempotencyKey={reply.idempotency_key}
                            onRetrySend={props.onRetrySend}
                            onDiscardPending={props.onDiscardPending}
                          />
                        ) : reply.reaction_summary.length > 0 ? (
                          <div className="community-interaction-reply-reactions">
                            <ReactionSummary
                              rows={reply.reaction_summary}
                              viewerEmojis={reply.viewer_emojis}
                              onToggle={(emoji) => props.onToggleReaction?.("reply", reply.id, emoji)}
                            />
                            {props.onToggleReaction ? (
                              <EmojiPickerButton
                                className="community-interaction-reaction-add"
                                label="Add reaction"
                                onPick={(emoji) => props.onToggleReaction?.("reply", reply.id, emoji)}
                              />
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          {drawerScroll.showJumpToLatest ? (
            <button
              type="button"
              className="community-interaction-jump-latest community-interaction-drawer-jump-latest"
              onClick={() => drawerScroll.jumpToLatest("smooth")}
            >
              <span aria-hidden="true">↓</span> Latest
            </button>
          ) : null}
          {!props.floatingComposers ? renderTyping(selectedRoot.root.id) : null}
          {props.drawerComposer ? (
            <div className="community-interaction-drawer-composer" ref={drawerComposerRef}>
              {props.floatingComposers ? renderTyping(selectedRoot.root.id) : null}
              {props.drawerComposer}
            </div>
          ) : null}
        </ThreadSurface>
      ) : null}
      {props.communityId && props.activeChannel ? <ChannelRosterPanel
        isPodRoom={props.activeChannel.access_mode === "restricted"}
        onCloseNarrow={closePeople}
        narrowOpen={peopleOpen}
        pinned={props.pinnedRoot ? (() => {
          const pinnedText = stripSharedAttachmentSummary(
            bundleText(props.pinnedRoot.content_blocks, props.pinnedRoot.root.content_summary),
            props.pinnedRoot.attachments.length > 0,
          );
          const plainLabel = (props.pinnedRoot.root.title || pinnedText || props.pinnedRoot.root.content_summary || "Pinned post")
            .replace(/^#{1,6}\s+/gm, "")
            .replace(/(\*\*|__|~~|`)/g, "")
            .replace(/^\s*[-*+]\s+/gm, "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 80);
          return {
            label: plainLabel || "Pinned post",
            author: actorLabel(props.pinnedRoot.root, props.displayName, props.activeCommunityName),
            at: props.pinnedRoot.root.created_at ?? null,
            title: props.pinnedRoot.root.title?.trim() || null,
            excerpt: pinnedText || String(props.pinnedRoot.root.content_summary ?? "").trim().slice(0, 280),
            body: pinnedText ? (
              <InteractionBody
                fromGuide={props.pinnedRoot.root.actor_type === "community_agent"}
                text={pinnedText}
                renderTextWithLinks={props.renderTextWithLinks}
                mentionContext={buildMentionContext(props.pinnedRoot.mentions)}
              />
            ) : null,
            onOpen: () => props.onSelectRoot(props.pinnedRoot!.root.id),
            ...(props.canManagePinnedRoot && props.onSetPinnedRoot ? { onUnpin: () => void props.onSetPinnedRoot?.(null), unpinning: Boolean(props.isUpdatingPinnedRoot) } : {}),
          };
        })() : null}
        channelDescription={channelDescription || null}
        {...communityRosterProps(props)}
        key={`${props.communityId}:${props.activeChannel?.id ?? "general"}`}
        memberDetailOpen={hasDetailPanel}
        channelId={props.activeChannel?.is_general ? undefined : props.activeChannel?.id}
      /> : null}
    </div>
    </>
  );
}

// What the people panel needs about the community and the viewer, whether it
// sits beside a channel or is the Members page (WebCommunityMembersPage).
export function communityRosterProps(props: WebCommunityInteractionProjectionProps) {

  return {
    joinReview: {
      canReviewJoinRequests: props.canReviewCommunityJoinRequests,
      joinReviewMode: props.communityJoinReviewMode,
      pendingJoinRequests: props.communityJoinRequests,
      isLoadingJoinRequests: props.isLoadingCommunityJoinRequests,
      joinRequestsError: props.communityJoinRequestsError,
      decidingJoinRequestId: props.decidingCommunityJoinRequestId,
      onApproveJoinRequest: props.onApproveCommunityJoinRequest,
      onDenyJoinRequest: props.onDenyCommunityJoinRequest,
      displayName: props.displayName,
    },
    admission: props.admission,
    communityName: props.activeCommunityName,
    presenceSummary: props.presenceSummary,
    isLoadingPresence: props.isLoadingCommunityPresence,
    currentUserId: props.currentUserId,
    onMessageUser: props.onMessageUser,
    // Hosts get the Members page (table, board, and the one profile with its ⋯ menu).
    canManageMembers: Boolean(props.canManageCommunityMembers),
    onOpenProfile: props.onOpenProfile,
    getAvatarColor: props.getAvatarColor,
    getInitials: props.getInitials,
  };
}
