import { GuideVoice } from "../../../../shared/entityChipsUi";
import { useStickyBottomScroll } from "../../../../shared/useStickyBottomScroll";
import type { CommunityChatMediaImage } from "../../../../shared/CommunityChatMediaGrid";
import { WebCommunityChatLightboxModal } from "./WebCommunityChatLightboxModal";
import { useCommunityAgentOn } from "../controllers/communityAgentOn";
import { enterSendsMessage, isImeComposing } from "../controllers/communityComposerTextEditing";
import {
  Fragment,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  forwardRef,
  type ClipboardEvent,
  type ComponentProps,
  type Dispatch,
  type DragEvent,
  type FormEvent,
  type SetStateAction,
} from "react";
import { WebCommunityHomeSection, type WebCommunityHomeSectionProps } from "./WebCommunityHomeSection";
import {
  Check,
  Copy,
  LoaderCircle,
  MessageSquarePlus,
  Sparkles,
  Square,
  X,
  House,
  ArrowLeft,
} from "lucide-react";
import { useRouteDetail, writeRouteDetail } from "../../../../shared/routeDetails";
import { Chips, Dock, Icon, KitApp, Mine, Scroll, Talk, Theirs, Top, View, cx } from "../v1/kit";
import { getAuthUrl, type AuthSession } from "../auth";
import { CommunityComposerControls } from "./CommunityComposerControls";
import { GuideAsks, useGuideQuestions } from "../v1/KitGuideAsks";
import { renderMarkdown } from "../../../../shared/markdownUi";
import {
  extractTextFromContentJson,
  parseMessageAttachments,
} from "../../../../shared/communityMessageParsing";
import { CommunityChatMediaGrid } from "../../../../shared/CommunityChatMediaGrid";
import { partitionCommunityAttachments } from "../../../../shared/communityAttachmentUi";
import {
  COMMUNITY_AGENT_IMAGE_ACCEPT,
  validateCommunityAgentImageDrafts,
  type CommunityAgentImageAttachment,
} from "../../../../shared/communityAgentAttachments";
import { mergeVoiceTranscript } from "../../../../shared/voiceCapture";
import { VoiceInputButton } from "../../../../shared/VoiceInputButton";

// The host's three suggestions on Home (the mock's, made general).
const HOST_HOME_SUGGESTIONS = ["How was this week?", "Who is at risk of leaving?", "Who should I welcome?"];
// A member's, as the mock has them.
const MEMBER_HOME_SUGGESTIONS = ["What did I miss?", "Who should I meet?", "Draft my intro"];
// The kit composer grows to this height, then scrolls.
import {
  ensureCloudCommunityAgentConversation,
  startNewCloudCommunityAgentConversation,
  type CloudCommunityAgentChannel,
} from "../../../../shared/cloudCommunityAgentConversationGateway";
import {
  listConvexCloudNewestThreadMessagesByThreadKey,
  type CloudMessageTransportRow,
} from "../../../../shared/cloudThreadsRead";
import {
  isCloudflareAgentHarnessEnabledForThread,
  isCloudflareAgentTurnActive,
  openCloudflareAgentWebSocket,
  resumeCloudRuntimeTurn,
  type CloudflareAgentWsHandle,
} from "../../../../shared/cloudRuntimeTransport";
import { DEFAULT_ACTIVE_MODEL_ID } from "../../../../shared/modelCatalog";
import { COMMUNITY_AGENT_LIMIT_REACHED_CODE } from "../../../../shared/founderInference";
import { uploadCloudCommunityAgentImageFile } from "../../../../shared/cloudThreadsGateway";
import {
  buildCommunityAgentSurfacePresentation,
  type CommunityAgentSurfaceContextV1,
} from "../../../../shared/communityAgentSurfaceContext";
import { useWebTurnRunnerController } from "../../../../shared/useWebTurnRunnerController";
import type {
  InferenceIssueModalState,
  ThreadStreamingRuntimeEvent,
  ThreadStreamingState,
} from "../../../../shared/webTurnRunnerCore";
import { RuntimeLiveTimeline } from "./RuntimeLiveTimeline";
import type { WebCommunityRecord } from "../webAppContracts";
import "./WebCommunityAgentDock.css";
import { fitComposerHeight } from "../../../../shared/composerHeight";
import { communityAgentSessionKey } from "../../../../shared/communityAgentPageState";

type CommunityAgentMessage = Omit<CloudMessageTransportRow, "role"> & {
  role: "user" | "assistant" | "system";
};

const GUIDE_DAY_MS = 24 * 60 * 60 * 1000;

function guideLocalDayKey(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function formatGuideDayLabel(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const dayMs = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const todayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (dayMs === todayMs) return "Today";
  if (dayMs === todayMs - GUIDE_DAY_MS) return "Yesterday";
  return date.toLocaleDateString(
    [],
    date.getFullYear() === now.getFullYear()
      ? { month: "short", day: "numeric" }
      : { month: "short", day: "numeric", year: "numeric" },
  );
}

function formatGuideMessageTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function CopyGuideReplyButton(props: { text: string; timeLabel?: string; createdAt?: string | null }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);
  const handleCopy = () => {
    void navigator.clipboard?.writeText(props.text).then(() => {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => undefined);
  };
  return (
    <div className={cx("talk-acts")}>
      <button
        type="button"
        className={cx("talk-copy", copied && "is-copied")}
        onClick={handleCopy}
        aria-label={copied ? "Copied reply" : "Copy reply"}
      >
        {copied ? <Check size={12} strokeWidth={2} aria-hidden="true" /> : <Copy size={12} strokeWidth={1.8} aria-hidden="true" />}
        <span>{copied ? "Copied" : "Copy"}</span>
      </button>
      {props.timeLabel ? (
        <time className="community-agent-msg-time" dateTime={props.createdAt ?? undefined}>
          {props.timeLabel}
        </time>
      ) : null}
    </div>
  );
}

type AgentScope = {
  userId: string | null;
  surfaceKey: string;
  generation: number;
};

type ActiveThreadContext = {
  communityId: string | null;
  contextVersion: number;
};

export type WebCommunityAgentDockHandle = {
  appendTranscript: (transcript: string) => void;
  focusInput: () => void;
  // Sends a question from the command palette, only to the community it was
  // asked in: "sent", "not_ready" (Home's box isn't on the page yet, or the
  // guide is busy) or "other_community" (stop: never send it elsewhere).
  ask: (question: string, communityId: string) => "sent" | "not_ready" | "other_community";
  // When the guide stays busy, the question waits in Home's box instead.
  draft: (question: string, communityId: string) => boolean;
};

type CommunityAgentImageDraft = Omit<CommunityAgentImageAttachment, "storage_id"> & {
  file: File;
  previewUrl: string;
  storage_id?: string | null;
};

type CommunityAgentRetryState = {
  signature: string;
  text: string;
  messageId: string;
  attachments: CommunityAgentImageDraft[];
};

export type WebCommunityAgentDockProps = {
  pageMode?: boolean;
  pageActive?: boolean;
  isVisible: boolean;
  isSuppressed?: boolean;
  canManageResources?: boolean;
  mobileShellActive?: boolean;
  onRequestOpen?: () => void;
  mobileRoot?: boolean;
  community: WebCommunityRecord | null;
  surfaceContext: CommunityAgentSurfaceContextV1 | null;
  session: AuthSession | null;
  ensureSession: (
    session?: AuthSession | null,
    source?: string,
    options?: { forceRefresh?: boolean },
  ) => Promise<AuthSession | null>;
  fetchPublic: (url: string, init?: RequestInit) => Promise<Response>;
  fetchAuth: (
    url: string,
    init: RequestInit,
    session: AuthSession,
  ) => Promise<Response>;
  voiceButtonProps: ComponentProps<typeof VoiceInputButton>;
  finalizeVoiceInputForSubmit?: () => Promise<string>;
  onStartBuilder?: () => void;
  onOpenSoulAndMemory?: () => void;
  // Design system v1: the owner's Home above the conversation (page mode only).
  home?: Omit<WebCommunityHomeSectionProps, "session" | "ensureSession"> | null;
};

const COMMUNITY_AGENT_LIMIT_CODE = COMMUNITY_AGENT_LIMIT_REACHED_CODE;

function buildDraftSignature(text: string, attachments: readonly CommunityAgentImageDraft[]): string {
  return `${text}\u0000${attachments.map((attachment) => attachment.id).join(",")}`;
}

function CommunityAgentAttachmentViews(props: {
  attachments: ReturnType<typeof parseMessageAttachments>;
  onOpenImage?: (images: CommunityChatMediaImage[], index: number) => void;
}) {
  const { imageAttachments } = partitionCommunityAttachments(props.attachments);
  if (imageAttachments.length === 0) return null;
  const images: CommunityChatMediaImage[] = imageAttachments.map((item) => ({
    id: item.attachment.id,
    url: item.url,
    previewUrl: item.previewUrl,
    fullUrl: item.fullUrl,
    name: item.name,
    width: item.attachment.width ?? null,
    height: item.attachment.height ?? null,
  }));
  return (
    <CommunityChatMediaGrid
      images={images}
      className="community-agent-dock-media-grid"
      onOpenImage={(items, index) => {
        if (props.onOpenImage) {
          props.onOpenImage(items, index);
          return;
        }
        const url = String(items[index]?.fullUrl ?? items[index]?.url ?? "").trim();
        if (url) window.open(url, "_blank", "noopener,noreferrer");
      }}
    />
  );
}

function normalizeMessages(rows: CloudMessageTransportRow[]): CommunityAgentMessage[] {
  return rows
    .filter(
      (row): row is CloudMessageTransportRow & { role: CommunityAgentMessage["role"] } =>
        row.role === "user" || row.role === "assistant" || row.role === "system",
    )
    .sort((a, b) => a.seq - b.seq);
}

function hasSequencedAssistantText(events: ThreadStreamingRuntimeEvent[]): boolean {
  return events.some((event) => event.event_type === "assistant_text_delta");
}

function formatInferenceIssue(issue: InferenceIssueModalState | null): string | null {
  if (!issue) return null;
  if (issue.reason === "provider_connection_required") {
    return "The community agent is off. Ask the community owner to turn on a Guide or Chief of Staff plan.";
  }
  return issue.message?.trim() || "The community agent could not complete this turn. Try again.";
}

// The unsent text to the guide, per person and community. It outlives the
// page itself: a phone's tabs rebuild the page when you look at Inbox and come
// back, and the words you were writing should still be there.
const unsentGuideText = new Map<string, string>();

export const WebCommunityAgentDock = forwardRef<WebCommunityAgentDockHandle, WebCommunityAgentDockProps>(
function WebCommunityAgentDock(props, ref) {
  const communityId = props.community?.id ?? null;
  const unsentTextKey = communityAgentSessionKey(props.session?.user.id, communityId);
  const [guideLightboxImages, setGuideLightboxImages] = useState<CommunityChatMediaImage[]>([]);
  const [guideLightboxIndex, setGuideLightboxIndex] = useState(0);
  const openGuideLightbox = useCallback((images: CommunityChatMediaImage[], index: number) => {
    setGuideLightboxImages(images);
    setGuideLightboxIndex(index);
  }, []);
  const closeGuideLightbox = useCallback(() => {
    setGuideLightboxImages([]);
    setGuideLightboxIndex(0);
  }, []);
  const communityName = String(props.community?.name ?? "").trim();
  const isOpenSurface = props.pageMode
    ? Boolean(props.pageActive)
    : Boolean(props.mobileShellActive && props.mobileRoot);
  const [threadKey, setThreadKey] = useState<string | null>(null);
  const [episodeId, setEpisodeId] = useState<string | null>(null);
  const [, setThreadContext] = useState<ActiveThreadContext | null>(null);
  const [messages, setMessages] = useState<CommunityAgentMessage[]>([]);
  const [input, setInput] = useState(() => unsentGuideText.get(unsentTextKey) ?? "");
  useEffect(() => {
    if (input) unsentGuideText.set(unsentTextKey, input);
    else unsentGuideText.delete(unsentTextKey);
  }, [input, unsentTextKey]);
  const [attachments, setAttachments] = useState<CommunityAgentImageDraft[]>([]);
  const [isUploadingAttachments, setIsUploadingAttachments] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isAttachmentDragOver, setIsAttachmentDragOver] = useState(false);
  const [isPreparing, setIsPreparing] = useState(false);
  const [isStartingNewChat, setIsStartingNewChat] = useState(false);
  const [talkFromBrief, setTalkFromBrief] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [steeredNotice, setSteeredNotice] = useState<string | null>(null);
  const [inferenceIssue, setInferenceIssue] = useState<InferenceIssueModalState | null>(null);
  const [sendingByThread, setSendingByThread] = useState<Record<string, boolean>>({});
  const [streamingByThread, setStreamingByThread] = useState<
    Record<string, ThreadStreamingState<never, never, never>>
  >({});
  const [, setRuntimeEventsByRunId] = useState<Record<string, ThreadStreamingRuntimeEvent[]>>({});
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const kitDockRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // Home on the kit uses the mock's one-line field instead of the textarea.
  const kitInputRef = useRef<HTMLTextAreaElement | null>(null);
  // Home's box grows with what you type (Shift+Enter adds a line), up to a
  // limit, and shrinks back when the message goes (Nov 13).
  useEffect(() => {
    const box = kitInputRef.current;
    if (!box) return;
    fitComposerHeight(box);
  }, [input]);
  // Track the floating Home dock's live height (including multi-line drafts,
  // image previews, and GuideAsks approval cards) so the bottom of the latest
  // reply always clears the dock at maximum scroll.
  useEffect(() => {
    const dockEl = kitDockRef.current;
    const scrollEl = scrollRef.current;
    if (!dockEl || !scrollEl) return;
    const sync = () => {
      const h = Math.ceil(dockEl.getBoundingClientRect().height);
      if (h > 0) scrollEl.style.setProperty("--kit-home-dock-height", `${h}px`);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(dockEl);
    return () => {
      observer.disconnect();
      scrollEl.style.removeProperty("--kit-home-dock-height");
    };
  }, [props.isVisible, props.pageMode, props.community?.id, Boolean(props.home)]);
  // Home is a page whose main thing is its box, so opening it puts the cursor
  // there (Neil, Nov 14). Not on touch screens, where that raises the
  // keyboard, and never over something the person is already typing in.
  useEffect(() => {
    if (!props.pageMode || !props.pageActive || props.isSuppressed) return;
    if (typeof window === "undefined" || window.matchMedia?.("(pointer: coarse)").matches) return;
    // On a first load the box arrives a moment after the page: look for it
    // for a couple of seconds' worth of frames, focus it once, then stop.
    let frames = 0;
    let frame = 0;
    const look = () => {
      const box = kitInputRef.current ?? textareaRef.current;
      frames += 1;
      if (!box || box.disabled || box.offsetParent === null) {
        if (frames < 150) frame = window.requestAnimationFrame(look);
        return;
      }
      const active = document.activeElement;
      if (active === box) return;
      if (active instanceof HTMLElement && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName) || active.closest("[role='dialog'], .modal"))) return;
      box.focus({ preventScroll: true });
    };
    frame = window.requestAnimationFrame(look);
    return () => window.cancelAnimationFrame(frame);
  }, [props.pageMode, props.pageActive, props.isSuppressed, props.community?.id]);
  const composerFormRef = useRef<HTMLFormElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachmentsRef = useRef<CommunityAgentImageDraft[]>([]);
  const draftTextRef = useRef(input);
  const submitInFlightRef = useRef(false);
  const steerInFlightRef = useRef(false);
  const sendSuggestionRef = useRef<(text: string) => void>(() => undefined);
  const askReadyRef = useRef(false);
  const retryRef = useRef<CommunityAgentRetryState | null>(null);
  const runUiScopeRef = useRef<AgentScope | null>(null);
  const activeThreadKeyRef = useRef<string | null>(null);
  const activeThreadContextRef = useRef<ActiveThreadContext | null>(null);
  const surfaceKey = JSON.stringify([
    props.pageMode ? "community-conversation" : props.surfaceContext,
    communityId,
  ]);
  const agentScopeRef = useRef<AgentScope>({
    userId: props.session?.user.id ?? null,
    surfaceKey,
    generation: 0,
  });
  const scopeUserId = props.session?.user.id ?? null;
  const surfaceKind = props.surfaceContext?.kind ?? null;
  const isConversationSurfaceActive = isOpenSurface;
  if (
    agentScopeRef.current.userId !== scopeUserId ||
    agentScopeRef.current.surfaceKey !== surfaceKey
  ) {
    agentScopeRef.current = {
      userId: scopeUserId,
      surfaceKey,
      generation: agentScopeRef.current.generation + 1,
    };
  }

  const setAttachmentDrafts = useCallback((next: CommunityAgentImageDraft[]) => {
    attachmentsRef.current = next;
    setAttachments(next);
  }, []);

  const revokeDraftPreviews = useCallback((drafts: readonly CommunityAgentImageDraft[]) => {
    for (const draft of drafts) URL.revokeObjectURL(draft.previewUrl);
  }, []);

  const clearAttachmentDrafts = useCallback(() => {
    const current = attachmentsRef.current;
    attachmentsRef.current = [];
    setAttachments([]);
    revokeDraftPreviews(current);
  }, [revokeDraftPreviews]);

  useImperativeHandle(ref, () => ({
    appendTranscript: (transcript: string) => {
      const next = mergeVoiceTranscript(draftTextRef.current, transcript);
      draftTextRef.current = next;
      setInput(next);
    },
    focusInput: () => {
      if (kitInputRef.current) {
        kitInputRef.current.focus();
        return;
      }
      const inputElement = textareaRef.current;
      if (!inputElement) return;
      fitComposerHeight(inputElement);
      inputElement.focus();
    },
    ask: (question: string, askedInCommunityId: string) => {
      if (!communityId || communityId !== askedInCommunityId) return "other_community";
      if (!askReadyRef.current || !composerFormRef.current) return "not_ready";
      sendSuggestionRef.current(question);
      return "sent";
    },
    draft: (question: string, askedInCommunityId: string) => {
      if (!communityId || communityId !== askedInCommunityId || !composerFormRef.current) return false;
      draftTextRef.current = question;
      setInput(question);
      kitInputRef.current?.focus();
      return true;
    },
  }), [
    communityId,
    props.mobileShellActive,
    props.onRequestOpen,
  ]);

  const isCurrentScope = useCallback((scope: AgentScope): boolean => {
    const current = agentScopeRef.current;
    return current.userId === scope.userId && current.generation === scope.generation;
  }, []);

  const loadMessages = useCallback(
    async (
      targetThreadKey: string,
      session: AuthSession,
    ): Promise<CommunityAgentMessage[] | null> => {
      const scope = agentScopeRef.current;
      const rows = await listConvexCloudNewestThreadMessagesByThreadKey({
        session,
        threadKey: targetThreadKey,
        limit: 200,
      });
      if (!isCurrentScope(scope) || activeThreadKeyRef.current !== targetThreadKey) return null;
      const normalized = normalizeMessages(rows ?? []);
      setMessages(normalized);
      return normalized;
    },
    [isCurrentScope],
  );

  const setThreadError = useCallback(
    (
      targetThreadKey: string | null,
      value: string | null | ((previous: string | null) => string | null),
    ) => {
      if (targetThreadKey && targetThreadKey !== activeThreadKeyRef.current) return;
      setLocalError((previous) =>
        typeof value === "function" ? value(previous) : value,
      );
    },
    [],
  );

  const setInferenceIssueForActiveThread = useCallback<
    Dispatch<SetStateAction<InferenceIssueModalState | null>>
  >((value) => {
    setInferenceIssue((previous) => {
      const next = typeof value === "function" ? value(previous) : value;
      if (next?.threadId && next.threadId !== activeThreadKeyRef.current) return previous;
      return next;
    });
  }, []);

  const allowRunUiWrite = useCallback((): boolean => {
    const runScope = runUiScopeRef.current;
    return !runScope || isCurrentScope(runScope);
  }, [isCurrentScope]);

  const setScopedSendingByThread = useCallback<Dispatch<SetStateAction<Record<string, boolean>>>>(
    (value) => {
      if (allowRunUiWrite()) setSendingByThread(value);
    },
    [allowRunUiWrite],
  );

  const setScopedStreamingByThread = useCallback<
    Dispatch<SetStateAction<Record<string, ThreadStreamingState<never, never, never>>>>
  >((value) => {
    if (allowRunUiWrite()) setStreamingByThread(value);
  }, [allowRunUiWrite]);

  const setScopedRuntimeEventsByRunId = useCallback<
    Dispatch<SetStateAction<Record<string, ThreadStreamingRuntimeEvent[]>>>
  >((value) => {
    if (allowRunUiWrite()) setRuntimeEventsByRunId(value);
  }, [allowRunUiWrite]);

  const {
    createThreadMessage,
    runAgentTurn,
    stopStreamingTurn,
    detachStreamingTurnLocally,
    steerStreamingTurn,
    applyCloudflareAgentWsEvent,
  } = useWebTurnRunnerController<
    AuthSession,
    CommunityAgentMessage,
    never,
    never,
    never
  >({
    activeThreadId: threadKey,
    session: props.session,
    threadStreamingStateById: streamingByThread,
    getCloudRuntimeBaseUrl: getAuthUrl,
    getThreadById: (targetThreadKey) =>
      targetThreadKey === threadKey && activeThreadContextRef.current
        ? {
            id: targetThreadKey,
            title: "Community agent",
            model_id: DEFAULT_ACTIVE_MODEL_ID,
            community_id: activeThreadContextRef.current.communityId,
            context_version: activeThreadContextRef.current.contextVersion,
          }
        : null,
    fetchAuth: props.fetchAuth,
    extractTextFromContentJson,
    parseMemoryUsedArray: () => [],
    parseHistoryUsedArray: () => [],
    extractCommunityEvidenceUsedV1: () => null,
    loadThreadMessages: async (targetThreadKey, session) => {
      if (!allowRunUiWrite()) return;
      await loadMessages(targetThreadKey, session);
    },
    loadThreads: async () => undefined,
    showMemoryToastMessage: () => undefined,
    setThreadErrorForThread: (targetThreadKey, value) => {
      if (allowRunUiWrite()) setThreadError(targetThreadKey, value);
    },
    setInferenceIssueModal: (value) => {
      if (allowRunUiWrite()) setInferenceIssueForActiveThread(value);
    },
    setThreadSendingStateById: setScopedSendingByThread,
    setThreadStreamingStateById: setScopedStreamingByThread,
    setRuntimeEventsByRunId: setScopedRuntimeEventsByRunId,
  });

  // A new person or community starts clean. The first run is the page opening:
  // it keeps the unsent text it was given (unsentGuideText).
  const scopeResetRanRef = useRef(false);
  useEffect(() => {
    const opening = !scopeResetRanRef.current;
    scopeResetRanRef.current = true;
    const previousThreadKey = activeThreadKeyRef.current;
    if (previousThreadKey) {
      if (isCloudflareAgentTurnActive(previousThreadKey)) {
        detachStreamingTurnLocally(previousThreadKey);
      } else {
        stopStreamingTurn(previousThreadKey);
      }
    }
    activeThreadKeyRef.current = null;
    activeThreadContextRef.current = null;
    setThreadKey(null);
    setEpisodeId(null);
    setThreadContext(null);
    setMessages([]);
    setSendingByThread({});
    setStreamingByThread({});
    setIsPreparing(false);
    setIsStartingNewChat(false);
    submitInFlightRef.current = false;
    setIsSubmitting(false);
    if (!opening) {
      draftTextRef.current = "";
      setInput("");
    }
    clearAttachmentDrafts();
    setIsUploadingAttachments(false);
    setLocalError(null);
    setSteeredNotice(null);
    setInferenceIssue(null);
    retryRef.current = null;
  }, [clearAttachmentDrafts, props.session?.user.id, communityId, detachStreamingTurnLocally, stopStreamingTurn]);

  useEffect(() => () => {
    agentScopeRef.current = { ...agentScopeRef.current, generation: agentScopeRef.current.generation + 1 };
    const previousThreadKey = activeThreadKeyRef.current;
    activeThreadKeyRef.current = null;
    if (previousThreadKey) {
      if (isCloudflareAgentTurnActive(previousThreadKey)) {
        detachStreamingTurnLocally(previousThreadKey);
      } else {
        stopStreamingTurn(previousThreadKey);
      }
    }
  }, [detachStreamingTurnLocally, stopStreamingTurn]);

  const previousSurfaceKeyRef = useRef(surfaceKey);
  useEffect(() => {
    if (previousSurfaceKeyRef.current === surfaceKey) return;
    previousSurfaceKeyRef.current = surfaceKey;
    setSendingByThread({});
    setStreamingByThread({});
    setInferenceIssue(null);
    draftTextRef.current = "";
    setInput("");
    clearAttachmentDrafts();
    setIsUploadingAttachments(false);
    setIsAttachmentDragOver(false);
    retryRef.current = null;
    setLocalError(null);
  }, [clearAttachmentDrafts, surfaceKey]);

  useEffect(() => {
    return () => {
      revokeDraftPreviews(attachmentsRef.current);
    };
  }, [revokeDraftPreviews]);

  useEffect(() => {
    if (!props.isVisible) {
      setIsPreparing(false);
    }
  }, [props.isVisible]);

  useEffect(() => {
    if (
      !isConversationSurfaceActive ||
      !props.isVisible ||
      !surfaceKind ||
      !props.session
    ) return;
    let cancelled = false;
    if (activeThreadKeyRef.current) return;
    const scope = agentScopeRef.current;
    setIsPreparing(true);
    setLocalError(null);
    void (async () => {
      try {
        const usableSession = await props.ensureSession(
          props.session,
          "member_agent_dock_open",
        );
        if (!usableSession || cancelled || !isCurrentScope(scope)) return;
        const thread = await ensureCloudCommunityAgentConversation({
          session: usableSession,
          initialCommunityId: communityId,
        });
        if (cancelled || !isCurrentScope(scope)) return;
        activeThreadKeyRef.current = thread.thread_key;
        setThreadKey(thread.thread_key);
        setEpisodeId(thread.episode_id);
        activeThreadContextRef.current = {
          communityId: thread.community_id,
          contextVersion: thread.context_version,
        };
        setThreadContext(activeThreadContextRef.current);
        await loadMessages(thread.thread_key, usableSession);
      } catch (error) {
        if (cancelled || !isCurrentScope(scope)) return;
        console.warn("member_agent_dock_open_failed", error);
        setLocalError("The community agent could not open.");
      } finally {
        if (!cancelled && isCurrentScope(scope)) setIsPreparing(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    isConversationSurfaceActive,
    loadMessages,
    communityId,
    props.ensureSession,
    props.isVisible,
    props.session,
    surfaceKind,
    isCurrentScope,
  ]);

  // Refresh-proof Hibernating WebSocket observer for Cloudflare Pi DO turns.
  // Hydrates an in-flight turn on page reload / tab switch and streams live deltas + tool events.
  useEffect(() => {
    if (
      !isConversationSurfaceActive ||
      !props.isVisible ||
      !threadKey ||
      !props.session
    ) {
      return;
    }
    if (!isCloudflareAgentHarnessEnabledForThread({ threadKey })) {
      return;
    }

    const activeKey = threadKey;
    const scope = agentScopeRef.current;
    let disposed = false;
    let wsHandle: CloudflareAgentWsHandle | null = null;
    let reconnectTimer: number | null = null;
    let reconnectAttempts = 0;
    let pendingResync = false;

    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = (refreshSession: boolean) => {
      if (disposed || !isCurrentScope(scope)) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (reconnectAttempts >= 5) return;
      const delayMs = refreshSession
        ? Math.min(8_000, 250 * 2 ** reconnectAttempts)
        : Math.min(8_000, 1_000 * 2 ** reconnectAttempts);
      reconnectAttempts += 1;
      clearReconnectTimer();
      reconnectTimer = window.setTimeout(() => {
        if (disposed || !isCurrentScope(scope)) return;
        if (refreshSession) {
          void props
            .ensureSession(props.session, "member_agent_dock_ws_reconnect")
            .then((usable) => {
              if (disposed || !isCurrentScope(scope)) return;
              if (!usable) {
                scheduleReconnect(true);
                return;
              }
              connect(true);
            })
            .catch(() => {
              if (disposed || !isCurrentScope(scope)) return;
              scheduleReconnect(true);
            });
          return;
        }
        connect(true);
      }, delayMs);
    };

    const connect = (isResync: boolean) => {
      if (disposed || !isCurrentScope(scope)) return;
      clearReconnectTimer();
      wsHandle?.close();
      if (isResync) pendingResync = true;
      wsHandle = openCloudflareAgentWebSocket({
        threadKey: activeKey,
        onEvent: (event) => {
          if (disposed || !isCurrentScope(scope)) return;
          if (event.event === "error" && event.data.code === "auth_session_reconnect_required") {
            wsHandle?.close();
            wsHandle = null;
            scheduleReconnect(true);
            return;
          }
          reconnectAttempts = 0;
          const resyncFlag = event.event === "status" ? pendingResync : false;
          if (event.event === "status") pendingResync = false;
          applyCloudflareAgentWsEvent(activeKey, event, { isResync: resyncFlag });
        },
        onClose: ({ code }) => {
          wsHandle = null;
          if (disposed || !isCurrentScope(scope)) return;
          if (code === 1008 || code === 1000) return;
          // 4401: DO closed post-hibernation socket; 1006: abnormal close (including HTTP 401 on expired cookie).
          scheduleReconnect(code === 4401 || code === 1006);
        },
      });
    };

    connect(false);

    const handleVisibilityOrOnline = () => {
      if (disposed || !isCurrentScope(scope)) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (wsHandle) {
        pendingResync = true;
        wsHandle.sendPing();
      } else {
        reconnectAttempts = 0;
        scheduleReconnect(true);
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityOrOnline);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", handleVisibilityOrOnline);
    }

    return () => {
      disposed = true;
      clearReconnectTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityOrOnline);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleVisibilityOrOnline);
      }
      wsHandle?.close();
      wsHandle = null;
    };
  }, [
    applyCloudflareAgentWsEvent,
    isConversationSurfaceActive,
    isCurrentScope,
    props.ensureSession,
    props.isVisible,
    props.session,
    threadKey,
  ]);

  const streamingState = threadKey ? streamingByThread[threadKey] ?? null : null;
  const runtimeEvents = streamingState?.runtimeEvents ?? [];
  const streamedText = streamingState?.content?.trim() ?? "";
  const isSending = Boolean(threadKey && sendingByThread[threadKey]);
  const turnIsActive = isSending || Boolean(streamingState);
  const canSteerActiveTurn = Boolean(
    turnIsActive &&
      threadKey &&
      isCloudflareAgentTurnActive(threadKey) &&
      attachments.length === 0 &&
      !isUploadingAttachments &&
      !isPreparing &&
      !isStartingNewChat,
  );
  useEffect(() => {
    if (!turnIsActive) setSteeredNotice(null);
  }, [turnIsActive]);
  const composerIsBusy = turnIsActive || isUploadingAttachments || isSubmitting;
  const visibleMessages = messages.filter((message) => message.role !== "system");
  const memberLimitNotice =
    !localError && inferenceIssue?.code === COMMUNITY_AGENT_LIMIT_CODE
      ? formatInferenceIssue(inferenceIssue)
      : null;
  const dockError = memberLimitNotice ? null : localError ?? formatInferenceIssue(inferenceIssue);

  const observeThreadContext = useCallback((communityId: string | null, contextVersion: number) => {
    const next = {
      communityId: String(communityId ?? "").trim() || null,
      contextVersion: Math.max(0, Math.floor(contextVersion)),
    };
    activeThreadContextRef.current = next;
    setThreadContext(next);
  }, []);

  const synchronizeDesiredLens = useCallback(
    async (
      channel: CloudCommunityAgentChannel,
      session: AuthSession,
      desiredCommunityId: string | null,
    ): Promise<CloudCommunityAgentChannel> => {
      if (channel.community_id === desiredCommunityId) {
        observeThreadContext(channel.community_id, channel.context_version);
        return channel;
      }
      throw new Error("Community conversation scope does not match.");
    },
    [observeThreadContext],
  );

  const activateEmptyEpisode = useCallback((thread: CloudCommunityAgentChannel) => {
    activeThreadKeyRef.current = thread.thread_key;
    observeThreadContext(thread.community_id, thread.context_version);
    setThreadKey(thread.thread_key);
    setEpisodeId(thread.episode_id);
    setMessages([]);
    draftTextRef.current = "";
    setInput("");
    clearAttachmentDrafts();
    setIsUploadingAttachments(false);
    setSendingByThread({});
    setStreamingByThread({});
    retryRef.current = null;
  }, [clearAttachmentDrafts, observeThreadContext]);

  // With Home above the conversation, opening the page shows Home first; the
  // transcript follows the bottom again once a turn is under way.
  const homeActive = Boolean(props.pageMode && props.home);
  // Home's right-hand column lives beside the conversation, full height; Home
  // fills it through this element (WebCommunityHomeSection's asideContainer).
  const [homeRailElement, setHomeRailElement] = useState<HTMLElement | null>(null);
  const followConversationRef = useRef(false);
  const [homeRefreshKey, setHomeRefreshKey] = useState(0);
  // Home on the kit (design v1, the host): the conversation opens when you
  // talk, as the mock's "Talk it over" does. It is always the same one thread.
  // Open is part of Home's address (/home/talk), so a refresh or a link lands
  // in it and Back returns to the front of Home. Leaving Home drops it from
  // the address, so Home is at rest again each time you come back to it.
  const kitTalking = useRouteDetail("homeView") === "talk";
  useEffect(() => {
    if (!isOpenSurface) {
      followConversationRef.current = false;
      return;
    }
    setHomeRefreshKey((key) => key + 1);
  }, [isOpenSurface]);
  const followConversation = Boolean(streamedText || runtimeEvents.length > 0 || kitTalking);
  followConversationRef.current = followConversation;
  const guideScrollEnabled = Boolean(isOpenSurface && (!homeActive || followConversation));
  const lastVisibleMessage = visibleMessages[visibleMessages.length - 1] ?? null;
  const guideScroll = useStickyBottomScroll({
    scrollRef,
    composerRef: homeActive ? kitDockRef : composerFormRef,
    scopeKey: `${episodeId ?? threadKey ?? communityId ?? "none"}:${guideScrollEnabled ? "talk" : "home"}`,
    tailKey: `${visibleMessages.length}:${lastVisibleMessage?.id ?? ""}:${streamedText.length}:${runtimeEvents.length}`,
    enabled: guideScrollEnabled,
    topWhenDisabled: homeActive,
    ownTail: lastVisibleMessage?.role === "user" && !streamedText && runtimeEvents.length === 0,
  });

  const startNewChat = async () => {
    if (
      composerIsBusy ||
      isPreparing ||
      isStartingNewChat ||
      !episodeId ||
      !props.surfaceContext ||
      !props.session
    ) {
      return;
    }
    const scope = agentScopeRef.current;
    const expectedEpisodeId = episodeId;
    let usableSession: AuthSession | null = null;
    setIsStartingNewChat(true);
    setLocalError(null);
    setInferenceIssue(null);
    try {
      usableSession = await props.ensureSession(
        props.session,
        "member_agent_dock_new_chat",
      );
      if (!usableSession || !isCurrentScope(scope)) return;
      const thread = await startNewCloudCommunityAgentConversation({
        session: usableSession,
        initialCommunityId: communityId,
        expectedActiveEpisodeId: expectedEpisodeId,
      });
      if (!isCurrentScope(scope)) return;
      activateEmptyEpisode(thread);
    } catch (error) {
      if (!isCurrentScope(scope)) return;
      console.warn("member_agent_dock_new_chat_failed", error);
      if (usableSession) {
        try {
          const current = await ensureCloudCommunityAgentConversation({
            session: usableSession,
            initialCommunityId: communityId,
          });
          if (!isCurrentScope(scope)) return;
          if (current.episode_id !== expectedEpisodeId) {
            activateEmptyEpisode(current);
            try {
              await loadMessages(current.thread_key, usableSession);
            } catch (loadError) {
              if (!isCurrentScope(scope)) return;
              console.warn("member_agent_dock_new_chat_reconcile_load_failed", loadError);
              setLocalError("Your new chat is active, but its messages could not load.");
            }
            return;
          }
        } catch (reconcileError) {
          if (!isCurrentScope(scope)) return;
          console.warn("member_agent_dock_new_chat_reconcile_failed", reconcileError);
        }
      }
      setLocalError("The community agent could not start a new chat. Try again.");
    } finally {
      if (isCurrentScope(scope)) setIsStartingNewChat(false);
    }
  };

  const ingestAttachmentFiles = useCallback((files: readonly File[]) => {
    if (files.length === 0) return;
    const error = validateCommunityAgentImageDrafts(files, attachmentsRef.current);
    if (error) {
      setLocalError(error);
      return;
    }
    const next = [
      ...attachmentsRef.current,
      ...files.map((file) => ({
        id: crypto.randomUUID(),
        name: file.name || "image",
        type: "image" as const,
        mime: file.type,
        size: file.size,
        file,
        previewUrl: URL.createObjectURL(file),
        storage_id: null,
      })),
    ];
    setLocalError(null);
    setAttachmentDrafts(next);
  }, [setAttachmentDrafts]);

  const removeAttachment = useCallback((id: string) => {
    const removed = attachmentsRef.current.find((attachment) => attachment.id === id);
    if (removed) URL.revokeObjectURL(removed.previewUrl);
    setAttachmentDrafts(
      attachmentsRef.current.filter((attachment) => attachment.id !== id),
    );
    retryRef.current = null;
  }, [setAttachmentDrafts]);

  const handleAttachmentPaste = useCallback((event: ClipboardEvent<HTMLElement>) => {
    const files = Array.from(event.clipboardData.files ?? []).filter(
      (file): file is File => file instanceof File,
    );
    if (files.length === 0) return;
    event.preventDefault();
    ingestAttachmentFiles(files);
  }, [ingestAttachmentFiles]);

  const handleAttachmentDrop = useCallback((event: DragEvent<HTMLFormElement>) => {
    const files = Array.from(event.dataTransfer.files ?? []).filter(
      (file): file is File => file instanceof File,
    );
    if (files.length === 0) return;
    event.preventDefault();
    setIsAttachmentDragOver(false);
    ingestAttachmentFiles(files);
  }, [ingestAttachmentFiles]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const surfaceContext = props.surfaceContext;
    const session = props.session;
    let fellThroughFromSteer = false;

    // Mid-turn Steer: when a Cloudflare Pi DO turn is actively streaming,
    // typing a text message injects a live steer into the DO's Pi inbox.
    if (
      turnIsActive &&
      threadKey &&
      isCloudflareAgentTurnActive(threadKey) &&
      attachmentsRef.current.length === 0 &&
      !isUploadingAttachments &&
      !isPreparing &&
      !isStartingNewChat &&
      session
    ) {
      if (steerInFlightRef.current) return;
      const steerText = draftTextRef.current.trim();
      if (!steerText) return;
      const steerScope = agentScopeRef.current;
      steerInFlightRef.current = true;
      setLocalError(null);
      draftTextRef.current = "";
      setInput("");
      const restoreSteerDraft = () => {
        const currentText = draftTextRef.current.trim();
        const restoredText = currentText ? `${steerText}\n${currentText}` : steerText;
        draftTextRef.current = restoredText;
        setInput(restoredText);
      };
      try {
        const usableSession = await props.ensureSession(session, "member_agent_dock_steer");
        if (!isCurrentScope(steerScope)) return;
        if (!usableSession) {
          restoreSteerDraft();
          setLocalError("Please sign in again to steer your guide.");
          return;
        }
        const steerResult = await steerStreamingTurn(
          usableSession,
          threadKey,
          steerText,
          crypto.randomUUID(),
        );
        if (!isCurrentScope(steerScope)) return;
        if (steerResult.status === "steered") {
          const snippet = steerText.length > 72 ? `${steerText.slice(0, 72)}…` : steerText;
          setSteeredNotice(`Steered: ${snippet}`);
          return;
        }
        restoreSteerDraft();
        if (steerResult.status === "no_active_run" && !submitInFlightRef.current) {
          fellThroughFromSteer = true;
        } else if (steerResult.status !== "no_active_run") {
          setLocalError(
            steerResult.status === "error"
              ? steerResult.message
              : "Could not steer the active turn. Try again.",
          );
          return;
        } else {
          return;
        }
      } catch (error) {
        if (!isCurrentScope(steerScope)) return;
        restoreSteerDraft();
        setLocalError(
          error instanceof Error && error.message.trim()
            ? error.message
            : "Could not steer the active turn. Try again.",
        );
        return;
      } finally {
        steerInFlightRef.current = false;
      }
    }

    if (submitInFlightRef.current) return;
    if (
      (!fellThroughFromSteer && composerIsBusy) ||
      isPreparing ||
      isStartingNewChat ||
      !surfaceContext ||
      !session
    ) {
      return;
    }
    const desiredCommunityId =
      surfaceContext.kind === "community" ? communityId : null;
    if (surfaceContext.kind === "community" && !desiredCommunityId) {
      setLocalError("Still opening this community. Try again in a moment.");
      return;
    }

    submitInFlightRef.current = true;
    setIsSubmitting(true);
    setLocalError(null);
    setInferenceIssue(null);
    const scope = agentScopeRef.current;
    let text = "";
    let workingDrafts: CommunityAgentImageDraft[] = [];
    let signature = "";
    let messageId = "";
    let committed = false;
    let targetThreadKey: string | null = null;

    try {
      const voiceTranscript = await props.finalizeVoiceInputForSubmit?.() ?? "";
      if (!isCurrentScope(scope)) return;
      text = mergeVoiceTranscript(draftTextRef.current, voiceTranscript).trim();
      workingDrafts = attachmentsRef.current.slice();
      if (!text && workingDrafts.length === 0) return;

      signature = buildDraftSignature(text, workingDrafts);
      const retry = retryRef.current;
      messageId = retry?.signature === signature ? retry.messageId : crypto.randomUUID();
      if (retry?.signature === signature) workingDrafts = retry.attachments.slice();

      // Detach the submitted snapshot immediately. Anything entered after this
      // point belongs to the next turn and must never be cleared by this one.
      draftTextRef.current = "";
      setInput("");
      attachmentsRef.current = [];
      setAttachments([]);
      retryRef.current = null;
      setIsUploadingAttachments(workingDrafts.some((attachment) => !attachment.storage_id));

      const usableSession = await props.ensureSession(
        session,
        "member_agent_dock_send",
      );
      if (!usableSession) throw new Error("auth_session_required");
      if (!isCurrentScope(scope)) return;
      let thread = await ensureCloudCommunityAgentConversation({
        session: usableSession,
        initialCommunityId: desiredCommunityId,
      });
      if (!isCurrentScope(scope)) return;
      thread = await synchronizeDesiredLens(thread, usableSession, desiredCommunityId);
      if (!isCurrentScope(scope)) return;
      let activeMessages = messages;
      if (activeThreadKeyRef.current !== thread.thread_key) {
        activeThreadKeyRef.current = thread.thread_key;
        setThreadKey(thread.thread_key);
        setEpisodeId(thread.episode_id);
        setMessages([]);
        activeMessages = (await loadMessages(thread.thread_key, usableSession)) ?? [];
        if (!isCurrentScope(scope)) return;
      } else {
        setEpisodeId(thread.episode_id);
      }
      targetThreadKey = thread.thread_key;
      for (let index = 0; index < workingDrafts.length; index += 1) {
        const draft = workingDrafts[index]!;
        if (draft.storage_id) continue;
        const claimed = await uploadCloudCommunityAgentImageFile({
          session: usableSession,
          threadId: thread.thread_key,
          messageId,
          file: draft.file,
        });
        if (!isCurrentScope(scope)) return;
        workingDrafts = workingDrafts.map((candidate) =>
          candidate.id === draft.id
            ? {
                ...candidate,
                name: claimed.name,
                mime: claimed.mime,
                size: claimed.size,
                storage_id: claimed.storage_id,
              }
            : candidate,
        );
      }
      if (!isCurrentScope(scope)) return;
      const storedAttachments = workingDrafts.map((attachment) => ({
        id: attachment.id,
        name: attachment.name,
        type: "image" as const,
        mime: attachment.mime,
        size: attachment.size,
        storage_id: String(attachment.storage_id ?? "").trim(),
      }));
      setSendingByThread((previous) => ({ ...previous, [thread.thread_key]: true }));
      await createThreadMessage(usableSession, {
        id: messageId,
        threadId: thread.thread_key,
        role: "user",
        content_json: {
          text,
          ...(storedAttachments.length > 0 ? { attachments: storedAttachments } : null),
        },
      });
      committed = true;

      const optimisticAttachments = storedAttachments.map((attachment) => ({
        ...attachment,
        url: workingDrafts.find((draft) => draft.id === attachment.id)?.previewUrl ?? null,
      }));
      const optimisticMessage: CommunityAgentMessage = {
        id: messageId,
        thread_id: thread.thread_key,
        seq: activeMessages.length + 1,
        role: "user",
        content_json: {
          text,
          ...(optimisticAttachments.length > 0
            ? { attachments: optimisticAttachments }
            : null),
        },
        engine_id: null,
        model_id: null,
        run_id: null,
        created_at: new Date().toISOString(),
      };
      if (isCurrentScope(scope)) {
        const optimisticMessages = activeMessages.some((message) => message.id === messageId)
          ? activeMessages
          : [...activeMessages, optimisticMessage];
        setMessages(optimisticMessages);
      }

      // The message is durable now. Finish its captured turn even if navigation
      // changes; only the visible UI writes remain scoped to the current surface.
      runUiScopeRef.current = scope;
      const result = await runAgentTurn(usableSession, thread.thread_key, {
        preferredModelId: thread.model_id || DEFAULT_ACTIVE_MODEL_ID,
        mode: "respond",
        runIdHint: `member_agent_dock:${messageId}`,
        userMessageKey: messageId,
        invocationSurface: "member_agent_dock",
        surfaceContext,
        requestedFundingSource: "platform",
        requestedAgenticTools: true,
        replyToId: messageId,
        messages: [optimisticMessage],
        suppressStreamingUi: !isCurrentScope(scope),
      });
      if (result.error) throw new Error(result.error);
      if (isCurrentScope(scope)) {
        await loadMessages(thread.thread_key, usableSession);
      }
      revokeDraftPreviews(workingDrafts);
    } catch (error) {
      if (!isCurrentScope(scope)) {
        if (committed) revokeDraftPreviews(workingDrafts);
        return;
      }
      console.warn("member_agent_dock_send_failed", error);
      const currentText = draftTextRef.current.trim();
      const restoredText = currentText ? `${text}\n${currentText}` : text;
      draftTextRef.current = restoredText;
      setInput(restoredText);
      const currentDrafts = attachmentsRef.current;
      const restoredDrafts = [
        ...workingDrafts,
        ...currentDrafts.filter(
          (candidate) => !workingDrafts.some((draft) => draft.id === candidate.id),
        ),
      ];
      setAttachmentDrafts(restoredDrafts);
      if (text || workingDrafts.length > 0) {
        retryRef.current = { signature, text, messageId, attachments: workingDrafts };
      }
      setLocalError(
        error instanceof Error && error.message.trim()
          ? error.message
          : "Your message was not sent. Try again.",
      );
    } finally {
      submitInFlightRef.current = false;
      runUiScopeRef.current = null;
      setIsSubmitting(false);
      setIsUploadingAttachments(false);
      if (targetThreadKey) {
        setSendingByThread((previous) => {
          const next = { ...previous };
          delete next[targetThreadKey!];
          return next;
        });
      }
    }
  };

  if (!props.isVisible || !props.surfaceContext) return null;

  const legacyPresentation = buildCommunityAgentSurfacePresentation(
    props.surfaceContext,
    communityName,
  );
  const guideWording = Boolean(props.pageMode);
  const presentation = guideWording
    ? { ...legacyPresentation, title: props.home ? "Home" : "Your guide", surfaceLabel: communityName, emptyLabel: "How can I help?", composerLabel: "Ask your guide anything", loadingLabel: "Loading conversation" }
    : { ...legacyPresentation, title: "Agent", surfaceLabel: communityName, emptyLabel: "How can I help?", composerLabel: "Message the community agent", loadingLabel: "Loading conversation" };
  const shouldRenderStreamedText =
    Boolean(streamedText) && !hasSequencedAssistantText(runtimeEvents);

  // Everything said with the guide, live turn included. On Home on the kit it
  // is drawn as the mock's conversation (yours on the right, the guide's on the left).
  const conversation = (kit: boolean) => {
    let previousDayKey = "";
    return (
      <>
          {visibleMessages.map((message) => {
            const text = extractTextFromContentJson(message.content_json);
            const messageAttachments = parseMessageAttachments(message.content_json);
            if (kit) {
              const dayKey = guideLocalDayKey(message.created_at);
              const showDay = Boolean(dayKey && dayKey !== previousDayKey);
              if (dayKey) previousDayKey = dayKey;
              const dayLabel = showDay ? formatGuideDayLabel(message.created_at) : "";
              return (
                <Fragment key={message.id}>
                  {dayLabel ? <div className={cx("day")}>{dayLabel}</div> : null}
                  {(() => {
                    const timeLabel = formatGuideMessageTime(message.created_at);
                    return message.role === "assistant" ? (
                      <Theirs>
                        {text ? <GuideVoice>{renderMarkdown(text)}</GuideVoice> : null}
                        <CommunityAgentAttachmentViews attachments={messageAttachments} onOpenImage={openGuideLightbox} />
                        {text ? <CopyGuideReplyButton text={text} timeLabel={timeLabel} createdAt={message.created_at} /> : null}
                      </Theirs>
                    ) : (
                      <Mine>
                        {text}
                        <CommunityAgentAttachmentViews attachments={messageAttachments} onOpenImage={openGuideLightbox} />
                        {timeLabel ? (
                          <time className="community-agent-msg-time is-mine" dateTime={message.created_at ?? undefined}>
                            {timeLabel}
                          </time>
                        ) : null}
                      </Mine>
                    );
                  })()}
                </Fragment>
              );
            }
            const dockTimeLabel = formatGuideMessageTime(message.created_at);
            return (
              <article
                key={message.id}
                className={`community-agent-dock-message is-${message.role}${text ? "" : " is-media-only"}`}
                title={dockTimeLabel || undefined}
              >
                {text
                  ? message.role === "assistant"
                    ? <GuideVoice>{renderMarkdown(text)}</GuideVoice>
                    : <p>{text}</p>
                  : null}
                <CommunityAgentAttachmentViews attachments={messageAttachments} onOpenImage={openGuideLightbox} />
                {dockTimeLabel ? (
                  <time className="community-agent-msg-time" dateTime={message.created_at ?? undefined}>
                    {dockTimeLabel}
                  </time>
                ) : null}
              </article>
            );
          })}

          {isPreparing ? (
            <div className="community-agent-dock-reasoning">
              <LoaderCircle aria-hidden="true" />
              <span>{presentation.loadingLabel}</span>
            </div>
          ) : null}

          {isStartingNewChat ? (
            <div className="community-agent-dock-reasoning">
              <LoaderCircle aria-hidden="true" />
              <span>Starting fresh</span>
            </div>
          ) : null}

          {turnIsActive || shouldRenderStreamedText ? (
            <div className="community-agent-dock-live-turn">
              {runtimeEvents.length > 0 ? (
                <RuntimeLiveTimeline
                  events={runtimeEvents}
                  session={props.session}
                  renderReasoningMarkdown={renderMarkdown}
                  showActiveIndicators={turnIsActive}
                  showThinkingFooter={!shouldRenderStreamedText}
                />
              ) : turnIsActive ? (
                <div className="community-agent-dock-reasoning">
                  <LoaderCircle aria-hidden="true" />
                  <span>Getting oriented in {presentation.surfaceLabel}</span>
                </div>
              ) : null}
              {steeredNotice && turnIsActive ? (
                <div className="community-agent-dock-reasoning" role="status">
                  <span>{steeredNotice}</span>
                </div>
              ) : null}
              {shouldRenderStreamedText && kit ? (
                <Theirs>
                  <GuideVoice>{renderMarkdown(streamedText)}</GuideVoice>
                  {turnIsActive ? <span className="community-agent-dock-caret" aria-hidden="true" /> : null}
                </Theirs>
              ) : shouldRenderStreamedText ? (
                <article className="community-agent-dock-message is-assistant is-streaming">
                  <GuideVoice>{renderMarkdown(streamedText)}</GuideVoice>
                  {turnIsActive ? <span className="community-agent-dock-caret" aria-hidden="true" /> : null}
                </article>
              ) : null}
            </div>
          ) : null}

          {dockError ? <p className="community-agent-dock-error">{dockError}</p> : null}
          {memberLimitNotice ? (
            <div className="community-agent-dock-limit" role="status">
              <p>{memberLimitNotice}</p>
              {props.onStartBuilder ? (
                <button type="button" onClick={props.onStartBuilder}>
                  Build your own community — free
                </button>
              ) : null}
            </div>
          ) : null}
      </>
    );
  };

  // A turn under way, an approval waiting or an error opens the conversation
  // by itself, so nothing that needs you is hidden behind Home at rest.
  // Opening the guide's thread on arrival is not one of them: it loads behind
  // Home, so Home's layout is the same before and after (no top row moving).
  // What the guide asked before doing something for this person: shown above
  // the box where they type, on Home at rest and in the conversation. It
  // never holds Home in the conversation: a question left overnight waits
  // quietly above the box.
  const guideQuestions = useGuideQuestions(props.session, communityId || null, Boolean(props.home));
  const conversationNeedsYou =
    turnIsActive || Boolean(dockError) || Boolean(memberLimitNotice);
  // Home on the kit: Home in design v1, the host's and a member's, on desktop
  // and as the phone's Home tab.
  const agentOn = useCommunityAgentOn();
  const kitHome = homeActive && guideWording && Boolean(props.home);
  // The palette's question waits for Home's own box and an idle guide.
  askReadyRef.current = Boolean(kitHome) && !(composerIsBusy || isPreparing || isStartingNewChat);
  const kitHomeIsHost = props.home?.audience === "host";
  // Opening the conversation is a step Back returns from.
  const openTalk = (options?: { fromBrief?: boolean }) => {
    followConversationRef.current = true;
    setTalkFromBrief(Boolean(options?.fromBrief));
    writeRouteDetail("homeView", "talk");
  };
  const closeTalk = () => {
    followConversationRef.current = false;
    setTalkFromBrief(false);
    setLocalError(null);
    setInferenceIssue(null);
    writeRouteDetail("homeView", null);
    scrollRef.current?.scrollTo({ top: 0 });
  };
  // If browser Back leaves /home/talk while an error or limit notice is showing,
  // clear it so Home doesn't stay trapped in the conversation view.
  const prevKitTalkingRef = useRef(kitTalking);
  useEffect(() => {
    if (prevKitTalkingRef.current && !kitTalking && !turnIsActive) {
      setLocalError(null);
      setInferenceIssue(null);
    }
    prevKitTalkingRef.current = kitTalking;
  }, [kitTalking, turnIsActive]);
  const kitSubmit = (event: FormEvent) => {
    if (draftTextRef.current.trim() || attachmentsRef.current.length > 0) {
      setTalkFromBrief(false);
      openTalk();
    }
    void submit(event);
  };
  const sendSuggestion = (text: string) => {
    if (composerIsBusy || isPreparing || isStartingNewChat) return;
    draftTextRef.current = text;
    setInput(text);
    openTalk();
    window.requestAnimationFrame(() => composerFormRef.current?.requestSubmit());
  };
  sendSuggestionRef.current = sendSuggestion;
  const kitComposerPlaceholder = canSteerActiveTurn
    ? "Steer your guide mid-reply…"
    : (kitTalking || conversationNeedsYou) && talkFromBrief
      ? "Ask about today's brief, or tell your guide what to handle…"
      : presentation.composerLabel;
  const kitBody = kitHome && props.home ? (
    <section className={`community-agent-dock-panel has-home-rail is-kit-home${kitTalking || conversationNeedsYou ? " is-guide-talking" : ""}`} aria-label={presentation.title}>
      <KitApp view="home" host={kitHomeIsHost} part="main" talking={kitTalking || conversationNeedsYou}>
        <View index={0}>
          {/* Keep the top header pinned across both Home brief and conversation views. */}
          {/* While the guide is answering or waiting on you, the conversation stays open: the arrow waits too. */}
          <Top
            titleView={0}
            title={
              kitTalking || conversationNeedsYou ? (
                <button type="button" className="kit-home-back" onClick={closeTalk} disabled={turnIsActive} aria-label="Back to Home" title={turnIsActive ? "Your guide is still on this" : "Back to Home"}>
                  <ArrowLeft size={16} strokeWidth={1.8} aria-hidden="true" />Home
                </button>
              ) : (
                "Home"
              )
            }
          />
          <Scroll ref={scrollRef}>
            <WebCommunityHomeSection
              {...props.home}
              session={props.session}
              ensureSession={props.ensureSession}
              open={isOpenSurface}
              refreshKey={homeRefreshKey}
              asideContainer={homeRailElement}
              agentOn={agentOn}
              kit={{
                talking: kitTalking || conversationNeedsYou,
                hasConversation: visibleMessages.length > 0,
                talk: <Talk>{conversation(true)}</Talk>,
                onTalkItOver: (options) => {
                  openTalk(options);
                  kitInputRef.current?.focus();
                },
                onAskPrompt: sendSuggestion,
              }}
            />
          </Scroll>
          {/* No agent here: Home has no guide box (docs/specs/community-agent-gateway-v0.md). */}
          {agentOn && guideScrollEnabled && guideScroll.showJumpToLatest ? (
            <button
              type="button"
              className="community-interaction-jump-latest community-agent-jump-latest"
              onClick={() => guideScroll.jumpToLatest("smooth")}
            >
              <span aria-hidden="true">↓</span> Latest
            </button>
          ) : null}
          {agentOn ? <Dock ref={kitDockRef}>
            {communityId ? (
              <GuideAsks
                session={props.session}
                communityId={communityId}
                questions={guideQuestions}
                onAnswered={({ question }) => {
                  const targetThreadKey = question.threadKey || threadKey;
                  if (
                    question.askedBy ||
                    !targetThreadKey ||
                    !props.session ||
                    !isCloudflareAgentHarnessEnabledForThread({
                      threadKey: targetThreadKey,
                    })
                  ) {
                    return;
                  }
                  void props
                    .ensureSession(props.session, "member_agent_dock_resume")
                    .then((usable) => {
                      if (!usable) return;
                      return resumeCloudRuntimeTurn({
                        fetchAuth: props.fetchAuth,
                        session: usable,
                        threadId: targetThreadKey,
                        questionId: question.id,
                      });
                    })
                    .catch(() => undefined);
                }}
              />
            ) : null}
            {kitTalking || guideQuestions.length > 0 ? null : (
              <Chips chips={kitHomeIsHost ? HOST_HOME_SUGGESTIONS : MEMBER_HOME_SUGGESTIONS} onChip={sendSuggestion} />
            )}
            {attachments.length > 0 ? (
              <div className="community-agent-dock-composer-attachments">
                {attachments.map((attachment) => (
                  <div className="community-agent-dock-composer-image" key={attachment.id}>
                    <img src={attachment.previewUrl} alt={attachment.name} />
                    <button type="button" onClick={() => removeAttachment(attachment.id)} disabled={composerIsBusy} aria-label={`Remove ${attachment.name}`} title="Remove">
                      <X aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            <form
              ref={composerFormRef}
              className={cx("ask")}
              onSubmit={kitSubmit}
              onDragOver={(event) => {
                if (!Array.from(event.dataTransfer.types ?? []).includes("Files")) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "copy";
              }}
              onDrop={handleAttachmentDrop}
            >
              <Icon name="spark" extra="sp" />
              <textarea
                ref={kitInputRef}
                className="kit-ask-text has-mark"
                rows={1}
                value={input}
                onChange={(event) => {
                  draftTextRef.current = event.target.value;
                  setInput(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (enterSendsMessage(event)) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                onPaste={handleAttachmentPaste}
                placeholder={kitComposerPlaceholder}
                aria-label={kitComposerPlaceholder}
                disabled={isPreparing || isStartingNewChat}
              />
              {/* A picture for the guide to look at, or to put in a post for you. Dropping or pasting one worked already; this is the way in you can see. */}
              <input
                ref={fileInputRef}
                className="community-agent-dock-file-input"
                type="file"
                multiple
                accept={COMMUNITY_AGENT_IMAGE_ACCEPT}
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? []);
                  ingestAttachmentFiles(files);
                  event.currentTarget.value = "";
                }}
              />
              <button
                type="button"
                className={cx("ib")}
                onClick={() => fileInputRef.current?.click()}
                disabled={composerIsBusy || isPreparing || isStartingNewChat}
                aria-label="Attach a picture"
                title="Attach a picture"
              >
                <Icon name="image" />
              </button>
              <button
                type="button"
                className={cx("ib")}
                onClick={props.voiceButtonProps.onClick}
                disabled={props.voiceButtonProps.disabled || composerIsBusy || isPreparing || isStartingNewChat}
                aria-label={props.voiceButtonProps.title}
                aria-pressed={props.voiceButtonProps.state === "recording"}
                aria-busy={props.voiceButtonProps.state === "transcribing"}
                title={props.voiceButtonProps.title}
                style={props.voiceButtonProps.state === "idle" ? undefined : { color: "var(--aurora-ink)" }}
              >
                <Icon name="mic" />
              </button>
              {canSteerActiveTurn && input.trim() ? (
                <button
                  type="submit"
                  className={cx("send")}
                  aria-label="Steer guide"
                  title="Steer guide"
                >
                  <Icon name="up" />
                </button>
              ) : null}
              {runtimeEvents.length > 0 && threadKey ? (
                <button type="button" className={cx("send")} onClick={() => stopStreamingTurn(threadKey)} aria-label="Stop" title="Stop">
                  <Square aria-hidden="true" size={14} />
                </button>
              ) : (
                <button
                  type="submit"
                  className={cx("send")}
                  disabled={(!input.trim() && attachments.length === 0) || isUploadingAttachments || isPreparing || isStartingNewChat}
                  aria-label="Send message"
                  title="Send"
                >
                  <Icon name="up" />
                </button>
              )}
            </form>
          </Dock> : null}
        </View>
      </KitApp>
      <div className="community-home-rail" ref={setHomeRailElement} />
    </section>
  ) : null;

  return (
    <>
    <aside
      id="polynet-community-agent-surface"
      className={`community-agent-dock${props.pageMode ? " community-agent-page" : ""}${isOpenSurface ? " is-open" : ""}${props.mobileRoot ? " mobile-root" : ""}${props.isSuppressed ? " is-suppressed" : ""}`}
      aria-live="polite"
    >
      {kitBody ?? <section className={`community-agent-dock-panel${homeActive ? " has-home-rail" : ""}`} aria-label={presentation.title}>
        <header className={props.pageMode ? "community-channel-header community-agent-page-header" : "community-agent-dock-header"}>
          {props.pageMode ? <div className="community-channel-header-identity">{guideWording && props.home ? <House size={18} aria-hidden="true" /> : <Sparkles size={18} aria-hidden="true" />}<h1>{presentation.title}</h1></div> : <div className="community-agent-dock-identity">
            {!props.pageMode && <span className="community-agent-dock-avatar" aria-hidden="true">
              <Sparkles />
            </span>}
            <span>
              <strong>{presentation.title}</strong>
              <small>
                {isUploadingAttachments
                  ? "Uploading images"
                  : turnIsActive
                    ? "Working"
                    : props.pageMode ? "Private conversation" : `${presentation.surfaceLabel} · Private conversation`}
              </small>
            </span>
          </div>}
          {/* Design system v1: one thread with the guide, so no "start fresh". */}
          {guideWording ? (
            agentOn && props.onOpenSoulAndMemory ? (
              <div className={props.pageMode ? "community-channel-header-actions" : "community-agent-dock-header-actions"}>
                <button
                  type="button"
                  className="kit-home-back"
                  onClick={props.onOpenSoulAndMemory}
                  title="View or edit your guide's Soul and Memory"
                >
                  Soul &amp; Memory
                </button>
              </div>
            ) : null
          ) : <div className={props.pageMode ? "community-channel-header-actions" : "community-agent-dock-header-actions"}>
            <button
              type="button"
              className={props.pageMode ? "community-channel-header-menu-trigger" : undefined}
              onClick={() => void startNewChat()}
              disabled={
                composerIsBusy ||
                isPreparing ||
                isStartingNewChat ||
                !episodeId
              }
              aria-label="Start fresh conversation"
              title="Start fresh conversation"
            >
              <MessageSquarePlus size={props.pageMode ? 18 : undefined} aria-hidden="true" />
            </button>
          </div>}
        </header>

        <div className="community-agent-dock-transcript" ref={scrollRef}>
          {!(props.pageMode && props.home) &&
          visibleMessages.length === 0 &&
          !composerIsBusy &&
          !isPreparing &&
          !isStartingNewChat ? (
            <div className="community-agent-dock-empty">
              <Sparkles aria-hidden="true" />
              <p>
                {presentation.emptyLabel}
              </p>
            </div>
          ) : null}

          {conversation(false)}
        </div>

        {homeActive ? <div className="community-home-rail" ref={setHomeRailElement} /> : null}
        {guideScrollEnabled && guideScroll.showJumpToLatest ? (
          <button
            type="button"
            className="community-interaction-jump-latest community-agent-jump-latest"
            onClick={() => guideScroll.jumpToLatest("smooth")}
          >
            <span aria-hidden="true">↓</span> Latest
          </button>
        ) : null}
        <div className="community-agent-dock-composer-shell">
          {attachments.length > 0 ? (
            <div className="community-agent-dock-composer-attachments">
              {attachments.map((attachment) => (
                <div className="community-agent-dock-composer-image" key={attachment.id}>
                  <img src={attachment.previewUrl} alt={attachment.name} />
                  {isUploadingAttachments && !attachment.storage_id ? (
                    <span aria-label={`Uploading ${attachment.name}`}>
                      <LoaderCircle aria-hidden="true" />
                    </span>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => removeAttachment(attachment.id)}
                    disabled={composerIsBusy}
                    aria-label={`Remove ${attachment.name}`}
                    title="Remove"
                  >
                    <X aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          <form
            ref={composerFormRef}
            className={`community-agent-dock-composer community-agent-composer chat-input-bar${isAttachmentDragOver ? " drag-over" : ""}`}
            onSubmit={submit}
            onDragEnter={(event) => {
              if (!Array.from(event.dataTransfer.types ?? []).includes("Files")) return;
              event.preventDefault();
              setIsAttachmentDragOver(true);
            }}
            onDragOver={(event) => {
              if (!Array.from(event.dataTransfer.types ?? []).includes("Files")) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
              setIsAttachmentDragOver(true);
            }}
            onDragLeave={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              setIsAttachmentDragOver(false);
            }}
            onDrop={handleAttachmentDrop}
          >
            <input
              ref={fileInputRef}
              className="community-agent-dock-file-input"
              type="file"
              multiple
              accept={COMMUNITY_AGENT_IMAGE_ACCEPT}
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? []);
                ingestAttachmentFiles(files);
                event.currentTarget.value = "";
              }}
            />
            <div className="community-composer-editor-row">
            <div className="mention-composer-field">
            <textarea
              className="chat-input"
              ref={textareaRef}
              value={input}
              onChange={(event) => {
                draftTextRef.current = event.target.value;
                setInput(event.target.value);
                fitComposerHeight(event.currentTarget);
              }}
              onPaste={handleAttachmentPaste}
              onKeyDown={(event) => {
                if (isImeComposing(event)) return;
                if (enterSendsMessage(event)) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder={canSteerActiveTurn ? "Steer your guide mid-reply…" : presentation.composerLabel}
              aria-label={canSteerActiveTurn ? "Steer your guide mid-reply…" : presentation.composerLabel}
              rows={1}
              disabled={isPreparing || isStartingNewChat}
            />
            </div>
            </div>
            <CommunityComposerControls
              contextKey={`agent:${threadKey ?? "new"}`}
              groupLabel="Message tools"
              attachLabel="Attach images"
              toolsDisabled={composerIsBusy || isPreparing || isStartingNewChat}
              attachDisabled={composerIsBusy || isPreparing || isStartingNewChat}
              onAttach={() => fileInputRef.current?.click()}
              voiceControl={<VoiceInputButton
              {...props.voiceButtonProps}
              disabled={
                props.voiceButtonProps.disabled ||
                composerIsBusy ||
                isPreparing ||
                isStartingNewChat
              }
            />}
              sendControl={runtimeEvents.length > 0 && threadKey ? (
              <>
                {canSteerActiveTurn && input.trim() ? (
                  <button
                    className="chat-send ask-send-btn ask-send-btn-v2"
                    type="submit"
                    aria-label="Steer guide"
                    title="Steer guide"
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M12 17V8M8.5 11.5 12 8l3.5 3.5" />
                    </svg>
                  </button>
                ) : null}
                <button
                  className="chat-send ask-send-btn ask-send-btn-v2"
                  type="button"
                  onClick={() => stopStreamingTurn(threadKey)}
                  aria-label="Stop"
                  title="Stop"
                >
                  <Square aria-hidden="true" />
                </button>
              </>
            ) : (
              <button
                className="chat-send ask-send-btn ask-send-btn-v2"
                type="submit"
                disabled={
                  (!input.trim() && attachments.length === 0) ||
                  isUploadingAttachments ||
                  isPreparing ||
                  isStartingNewChat
                }
                aria-label="Send message"
                title="Send"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 17V8M8.5 11.5 12 8l3.5 3.5" />
                </svg>
              </button>
            )}
            />
          </form>
        </div>
      </section>}
    </aside>
    <WebCommunityChatLightboxModal
      isOpen={guideLightboxImages.length > 0}
      images={guideLightboxImages}
      index={guideLightboxIndex}
      setIndex={setGuideLightboxIndex}
      onClose={closeGuideLightbox}
    />
    </>
  );
});
