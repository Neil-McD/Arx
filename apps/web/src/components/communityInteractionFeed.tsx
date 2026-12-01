import { GuideVoice } from "../../../../shared/entityChipsUi";
import { useHoverIntent } from "../../../../shared/useHoverIntent";
import { askInApp } from "../../../../shared/inAppConfirm";
import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { enterSendsMessage, isImeComposing } from "../controllers/communityComposerTextEditing";
import { CommunityChannelSessionContext } from "./CommunityChannelSessionContext";
import { downloadCloudCommunityChatAttachment } from "../../../../shared/cloudCommunityChatGateway";
import { resolveAuthPresentationIdentity, type AuthSessionLike } from "../../../../shared/authSession";
import {
  MessageCircle,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Sparkles,
  Trash2,
} from "lucide-react";
import { EmojiPickerButton, QUICK_REACTIONS, ReactionSummary } from "./communityInteractionRowParts";
import { MessageLinkMedia } from "./MessageLinkMedia";
import { PdfDocumentCard } from "./PdfDocumentCard";
import { isPdfDocument, safeDocumentUrl } from "../../../../shared/messagePdf";
import { ChannelFeedSkeleton } from "./WebLoadingSkeleton";
import { Icon } from "../v1/kit";
import { groupInteractionFeed, resolveFirstUnreadRootId } from "./groupInteractionFeed";
import { MemberAvatarStack, type MemberAvatarStackFace } from "./MemberAvatarStack";
import type { WebCommunityInteractionProjectionProps } from "./WebCommunityInteractionProjection";
import type {
  CommunityInteractionAttachment,
  CommunityInteractionContentBlock,
  CommunityInteractionMention,
} from "../../../../shared/cloudCommunityInteractionsGateway";
import {
  splitBodyIntoMentionSegments,
  type ResolvedMentionForRendering,
} from "../../../../shared/communityMentionRendering";
import { ChatBlockMarkdown } from "../../../../shared/chatBlockMarkdownUi";
import { tokenizeChatContactText } from "../../../../shared/chatContactText";
import { renderChatInlineMarkdown } from "../../../../shared/chatInlineMarkdownUi";
import { partitionCommunityAttachments } from "../../../../shared/communityAttachmentUi";
import { CommunityChatMediaGrid, type CommunityChatMediaImage } from "../../../../shared/CommunityChatMediaGrid";
import { CommunityChatMediaPlayers } from "../../../../shared/CommunityChatMediaPlayers";
import type { CommunityTypingPresenceUser, UserProfile } from "../../../../shared/communityTypes";
import { UserAvatar } from "../../../../shared/UserAvatar";
import { interactionMentionsViewer } from "../controllers/communityMentionAttention";
import { resolveCommunityInteractionOverflowMenuPlacement } from "../controllers/resolveCommunityInteractionOverflowMenuPlacement";

export function actorLabel(
  actor: {
    actor_type: string;
    actor_user_id: string | null;
    actor_agent_key: string | null;
    on_behalf_of_user_id?: string | null;
  },
  displayName: (userId: string) => string,
  communityAgentDisplayName?: string,
): string {
  if (actor.actor_type === "community_agent") {
    const agent = String(communityAgentDisplayName ?? "").trim() || "Community agent";
    return actor.on_behalf_of_user_id ? `${agent} · for ${displayName(actor.on_behalf_of_user_id)}` : agent;
  }
  if (actor.actor_user_id) return displayName(actor.actor_user_id);
  if (actor.actor_agent_key) return actor.actor_agent_key.replace(/_/g, " ");
  if (actor.actor_type === "system") return "System";
  return "Member";
}

export function kindChipLabel(kind: string): string | null {
  if (kind === "discussion") return null;
  if (kind === "resource_share") return "Resource";
  if (kind === "agent_signal") return "Agent signal";
  if (kind === "announcement") return "Announcement";
  if (kind === "question") return "Question";
  return (
    kind
      .split("_")
      .filter(Boolean)
      .map((part) => part[0]?.toUpperCase() + part.slice(1))
      .join(" ") || null
  );
}

// The community's agent is tagged "guide".
export function agentBadgeLabel(actorType: string): string | null {
  if (actorType === "community_agent") return "guide";
  return null;
}

// The owner's own posts carry a quiet "host" tag.
export function hostBadgeLabel(
  root: { actor_type: string; actor_user_id: string | null },
  communityOwnerId: string | null | undefined,
): string | null {
  if (root.actor_type !== "human") return null;
  return communityOwnerId && root.actor_user_id === communityOwnerId ? "host" : null;
}

export function sortedBlocks(blocks: CommunityInteractionContentBlock[]): CommunityInteractionContentBlock[] {
  return [...blocks].sort((left, right) => left.block_order - right.block_order);
}

export function blockText(block: CommunityInteractionContentBlock): string {
  if (block.block_type === "markdown_text") return String(block.text ?? "").trim();
  if (block.block_type === "link") return String(block.text ?? block.url ?? "").trim();
  if (block.block_type === "workspace_ref") {
    const kind = String(block.workspace_ref_kind ?? "workspace").trim();
    const id = String(block.workspace_ref_id ?? "").trim();
    return [kind, id].filter(Boolean).join(": ");
  }
  if (block.block_type === "mention") {
    if (block.mentioned_user_id) return `@${block.mentioned_user_id}`;
    if (block.mentioned_agent_key) return `@${block.mentioned_agent_key}`;
    if (block.mentioned_role_key) return `@${block.mentioned_role_key}`;
  }
  return String(block.text ?? "").trim();
}

export function bundleText(blocks: CommunityInteractionContentBlock[], fallback: string): string {
  const orderedBlocks = sortedBlocks(blocks);
  const hasCanonicalMessageText = orderedBlocks.some(
    (block) => block.block_type === "markdown_text" && Boolean(blockText(block)),
  );
  const displayBlocks = hasCanonicalMessageText
    ? orderedBlocks.filter((block) => block.block_type !== "link")
    : orderedBlocks;
  const text = displayBlocks
    .map(blockText)
    .filter(Boolean)
    .join("\n\n")
    .trim();
  return text || fallback;
}

// An attachment-only post stores a "Shared attachment: name" summary line. The real attachment
// renders, so drop that redundant line from the displayed body.
export function stripSharedAttachmentSummary(text: string, hasAttachments: boolean): string {
  if (!hasAttachments) return text;
  return text
    .split(/\n{2,}/)
    .filter((part) => !/^shared attachments?:/i.test(part.trim()))
    .join("\n\n")
    .trim();
}

export function OverflowMenu(props: {
  onEdit?: () => void;
  onDelete?: () => void;
  onPin?: () => void;
  isPinned?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<"above" | "below">("below");
  const ref = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const updatePlacement = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    setPlacement(
      resolveCommunityInteractionOverflowMenuPlacement(
        trigger.getBoundingClientRect(),
        window.innerHeight,
      ),
    );
  }, []);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    updatePlacement();
    document.addEventListener("mousedown", onDown);
    window.addEventListener("resize", updatePlacement);
    window.addEventListener("scroll", updatePlacement, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("resize", updatePlacement);
      window.removeEventListener("scroll", updatePlacement, true);
    };
  }, [open, updatePlacement]);
  if (!props.onEdit && !props.onDelete && !props.onPin) return null;
  return (
    <div className="community-interaction-emoji-picker" ref={ref}>
      <button
        ref={triggerRef}
        type="button"
        className="community-interaction-msg-action"
        aria-label="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        title="More actions"
        onClick={() => {
          if (!open) updatePlacement();
          setOpen((value) => !value);
        }}
      >
        <MoreHorizontal size={15} aria-hidden="true" />
      </button>
      {open ? (
        <div
          className={`community-interaction-overflow-menu is-${placement}`}
          data-placement={placement}
          role="menu"
        >
          {props.onPin ? (
            <button
              type="button"
              className="community-interaction-overflow-item"
              onClick={() => {
                props.onPin?.();
                setOpen(false);
              }}
            >
              {props.isPinned
                ? <><PinOff size={14} aria-hidden="true" /> Unpin from channel</>
                : <><Pin size={14} aria-hidden="true" /> Pin to channel</>}
            </button>
          ) : null}
          {props.onEdit ? (
            <button
              type="button"
              className="community-interaction-overflow-item"
              onClick={() => {
                props.onEdit?.();
                setOpen(false);
              }}
            >
              <Pencil size={14} aria-hidden="true" /> Edit
            </button>
          ) : null}
          {props.onDelete ? (
            <button
              type="button"
              className="community-interaction-overflow-item is-danger"
              onClick={() => {
                props.onDelete?.();
                setOpen(false);
              }}
            >
              <Trash2 size={14} aria-hidden="true" /> Delete
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function EditForm(props: {
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const syncHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const viewportCap =
      typeof window !== "undefined" && Number.isFinite(window.innerHeight) && window.innerHeight > 0
        ? Math.round(window.innerHeight * 0.45)
        : 360;
    const maxHeight = Math.min(Math.max(240, viewportCap), 480);
    const nextHeight = Math.max(88, Math.min(el.scrollHeight + 2, maxHeight));
    el.style.height = `${nextHeight}px`;
  }, []);

  useLayoutEffect(() => {
    syncHeight();
  }, [props.value, syncHeight]);

  useEffect(() => {
    const el = textareaRef.current;
    if (el) {
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
    }
    if (typeof window === "undefined") return;
    window.addEventListener("resize", syncHeight);
    return () => window.removeEventListener("resize", syncHeight);
  }, [syncHeight]);

  return (
    <div className="community-interaction-edit">
      <textarea
        ref={textareaRef}
        className="community-interaction-edit-input"
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        onKeyDown={(event) => {
          if (isImeComposing(event)) return;
          if (enterSendsMessage(event)) {
            event.preventDefault();
            props.onSave();
          } else if (event.key === "Escape") {
            event.preventDefault();
            props.onCancel();
          }
        }}
        rows={3}
        autoFocus
      />
      <div className="community-interaction-edit-actions">
        <button type="button" className="community-interaction-edit-cancel" onClick={props.onCancel}>
          Cancel
        </button>
        <button type="button" className="community-interaction-edit-save" onClick={props.onSave}>
          Save
        </button>
      </div>
    </div>
  );
}

export function MessageActions(props: {
  onReact: (emoji: string) => void;
  onReply?: () => void;
  replyLabel: string;
  onEdit?: () => void;
  onDelete?: () => void;
  onPin?: () => void;
  isPinned?: boolean;
  // Design v1's kit draws the bar with its own class (the mock's tools).
  className?: string;
}) {
  return (
    <div className={props.className ?? "community-interaction-msg-actions"}>
      {QUICK_REACTIONS.map((emoji) => (
        <button
          key={emoji}
          type="button"
          className="community-interaction-msg-action community-interaction-msg-emoji"
          onClick={() => props.onReact(emoji)}
          aria-label={`React with ${emoji}`}
          title={`React with ${emoji}`}
        >
          {emoji}
        </button>
      ))}
      <EmojiPickerButton
        className="community-interaction-msg-action"
        label="Add reaction"
        onPick={props.onReact}
      />
      {props.onReply ? (
        <button
          type="button"
          className="community-interaction-msg-action"
          onClick={props.onReply}
          aria-label={props.replyLabel}
          title={props.replyLabel}
        >
          <MessageSquare size={15} aria-hidden="true" />
        </button>
      ) : null}
      <OverflowMenu
        onEdit={props.onEdit}
        onDelete={props.onDelete}
        onPin={props.onPin}
        isPinned={props.isPinned}
      />
    </div>
  );
}

export function formatRelativeTime(iso: string): string {
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "";
  const seconds = Math.floor((Date.now() - ms) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

export function ActorAvatar(props: {
  label: string;
  seed: string;
  profile?: UserProfile | null;
  getAvatarColor: (seed: string) => string;
  getInitials: (value: string) => string;
  className?: string;
  online?: boolean;
}) {
  // The community agent (seed is its canonical agent key) wears the hollow
  // purple Sparkles everywhere an avatar renders — feed root, replies, thread —
  // never person initials. One chokepoint so no render path is missed.
  if (props.seed === "community_agent") {
    return (
      <span
        className={`${props.className ?? "community-interaction-avatar"} is-agent-avatar`}
        aria-hidden="true"
      >
        <Sparkles aria-hidden="true" />
      </span>
    );
  }
  const avatar = (
    <UserAvatar
      className={props.className ?? "community-interaction-avatar"}
      readyClassName="has-image"
      imageClassName="community-interaction-avatar-image"
      fallbackClassName="community-interaction-avatar-fallback"
      name={props.label}
      imageUrl={props.profile?.avatar_url}
      focusX={props.profile?.avatar_focus_x ?? 0.5}
      focusY={props.profile?.avatar_focus_y ?? 0.5}
      zoom={props.profile?.avatar_zoom ?? 1}
      fallback={<span>{props.getInitials(props.label)}</span>}
      fallbackStyle={{ backgroundColor: props.getAvatarColor(props.seed || props.label) }}
      loading="lazy"
      fetchPriority="low"
      alt=""
      aria-hidden={true}
    />
  );
  if (!props.online) return avatar;
  return (
    <span className="community-interaction-avatar-presence">
      {avatar}
      <span className="community-interaction-online-dot" aria-label="Online" />
    </span>
  );
}

export function ProfileHoverCard(props: {
  userId: string | null;
  label: string;
  seed: string;
  profile?: UserProfile | null;
  getAvatarColor: (seed: string) => string;
  getInitials: (value: string) => string;
  className?: string;
  currentUserId?: string | null;
  onOpenProfile?: (userId: string) => void;
  onMessageUser?: (userId: string) => void;
  children?: ReactNode;
  triggerClassName?: string;
  online?: boolean;
}) {
  const userId = props.userId;
  const { anchorRef, cardRef, open, placement, openHover, scheduleClose, closeNow } = useHoverIntent<HTMLSpanElement>({
    enabled: Boolean(userId),
    viewportSelector: ".community-interaction-feed-scroll, .community-interaction-drawer-scroll",
    maxCardHeight: 188,
  });

  const trigger = props.children ?? (
    <ActorAvatar
      label={props.label}
      seed={props.seed}
      profile={props.profile}
      getAvatarColor={props.getAvatarColor}
      getInitials={props.getInitials}
      className={props.className}
      online={props.online}
    />
  );
  if (!userId) return <>{trigger}</>;

  const handle = props.profile?.handle?.trim() || null;
  const handleLabel = handle ? (handle.startsWith("@") ? handle : `@${handle}`) : null;
  const bio = props.profile?.bio?.trim() || "";
  const canMessage = Boolean(props.onMessageUser) && userId !== props.currentUserId;

  return (
    <span
      className="community-interaction-avatar-hover"
      ref={anchorRef}
      onMouseEnter={openHover}
      onMouseLeave={scheduleClose}
    >
      <button
        type="button"
        className={props.triggerClassName ?? "community-interaction-avatar-trigger"}
        onClick={() => props.onOpenProfile?.(userId)}
        aria-label={`${props.label} profile`}
      >
        {trigger}
      </button>
      <div
        ref={cardRef}
        className={`chat-profile-hover-card${open ? " is-open" : ""}`}
        data-placement={placement}
        role="group"
        aria-label={`${props.label} profile preview`}
        onMouseEnter={openHover}
        onMouseLeave={scheduleClose}
        onKeyDown={(event) => {
          if (event.key === "Escape") closeNow();
        }}
      >
        <div className="chat-profile-hover-top">
          <UserAvatar
            className="chat-profile-hover-avatar"
            readyClassName="has-image"
            name={props.label}
            imageUrl={props.profile?.avatar_url ?? null}
            focusX={props.profile?.avatar_focus_x ?? 0.5}
            focusY={props.profile?.avatar_focus_y ?? 0.5}
            zoom={props.profile?.avatar_zoom ?? 1}
            alt={props.label}
            fallback={<span>{props.getInitials(props.label)}</span>}
            fallbackStyle={{ backgroundColor: props.getAvatarColor(props.seed || props.label) }}
          />
          <button
            type="button"
            className="community-profile-message-action"
            disabled={!canMessage}
            onClick={() => {
              if (canMessage) props.onMessageUser?.(userId);
            }}
          >
            <MessageCircle aria-hidden="true" />
            <span>Message</span>
          </button>
        </div>
        <div className="chat-profile-hover-identity">
          <div className="chat-profile-hover-name-row">
            <button
              type="button"
              className="chat-profile-hover-name"
              onClick={() => {
                closeNow();
                props.onOpenProfile?.(userId);
              }}
            >
              {props.label}
            </button>
          </div>
          {handleLabel ? <div className="chat-profile-hover-handle">{handleLabel}</div> : null}
        </div>
        {bio ? <div className="chat-profile-hover-bio">{bio}</div> : null}
      </div>
    </span>
  );
}

export function TypingIndicator(props: {
  users: CommunityTypingPresenceUser[];
  countCapped?: boolean;
  displayName: (userId: string) => string;
  getAvatarColor: (seed: string) => string;
  getInitials: (value: string) => string;
}) {
  if (props.users.length === 0) return null;
  const nameOf = (user: CommunityTypingPresenceUser) =>
    (user.display_name || props.displayName(user.user_id) || "Someone").split(" ")[0];
  const label =
    props.users.length === 1
      ? `${nameOf(props.users[0]!)} is typing`
      : props.users.length === 2
        ? `${nameOf(props.users[0]!)} and ${nameOf(props.users[1]!)} are typing`
        : `${nameOf(props.users[0]!)} and ${props.users.length - 1}${props.countCapped ? "+" : ""} others are typing`;
  return (
    <div className="community-interaction-typing" aria-live="polite">
      <span className="community-interaction-typing-avatars">
        {props.users.slice(0, 3).map((user) => (
          <UserAvatar
            key={user.user_id}
            className="community-interaction-typing-avatar"
            readyClassName="has-image"
            name={user.display_name || props.displayName(user.user_id)}
            imageUrl={user.avatar_url}
            focusX={user.avatar_focus_x}
            focusY={user.avatar_focus_y}
            zoom={user.avatar_zoom}
            alt=""
            aria-hidden={true}
            fallback={<span>{props.getInitials(user.display_name || props.displayName(user.user_id))}</span>}
            fallbackStyle={{ backgroundColor: props.getAvatarColor(user.user_id) }}
          />
        ))}
      </span>
      <span className="community-interaction-typing-dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span className="community-interaction-typing-label">{label}</span>
    </div>
  );
}

// Everything a mention chip needs to render, hover, and open a profile —
// bundled so call sites thread one object instead of eight props.
export type InteractionMentionContext = {
  mentions: CommunityInteractionMention[];
  displayName: (userId: string) => string;
  profilesByUserId?: Record<string, UserProfile>;
  currentUserId?: string | null;
  onOpenProfile?: (userId: string) => void;
  onMessageUser?: (userId: string) => void;
  getAvatarColor: (seed: string) => string;
  getInitials: (value: string) => string;
  // Label for community_agent mentions (default policy: the community's name).
  communityAgentDisplayName?: string;
};

function resolveMentionsForRendering(
  context: InteractionMentionContext,
): ResolvedMentionForRendering[] {
  const resolved: ResolvedMentionForRendering[] = [];
  const seenRoleKeys = new Set<string>();
  for (const mention of context.mentions) {
    const roleKey = String(mention.mentioned_role_key ?? "").trim();
    if (roleKey === "everybody" && !seenRoleKeys.has(roleKey)) {
      seenRoleKeys.add(roleKey);
      resolved.push({
        key: `role:${roleKey}`,
        label: roleKey,
        kind: "role",
        userId: null,
        isSelf: false,
      });
    }
    if (mention.mention_kind === "user" && mention.mentioned_user_id) {
      const userId = String(mention.mentioned_user_id);
      const handle = context.profilesByUserId?.[userId]?.handle?.trim();
      // Handles are the ONLY chip token for users (@handle — unique, stable).
      // Display-name text never chips: pre-handle messages and hand-typed
      // names stay plain text by design.
      if (!handle) continue;
      resolved.push({
        key: mention.id,
        label: handle,
        kind: mention.mention_kind,
        userId,
        isSelf: Boolean(context.currentUserId && userId === context.currentUserId),
      });
      continue;
    }
    if (mention.mention_kind === "community_agent") {
      resolved.push({
        key: mention.id,
        label: String(context.communityAgentDisplayName ?? "").trim(),
        kind: mention.mention_kind,
        userId: null,
        isSelf: false,
      });
    }
  }
  return resolved;
}

function MentionChipSpan(props: {
  text: string;
  mention: ResolvedMentionForRendering;
  context: InteractionMentionContext;
}) {
  const { mention, context } = props;
  const isAgent = mention.kind === "community_agent";
  const isRole = mention.kind === "role";
  const chipClassName = `community-mention-chip${mention.isSelf ? " is-self" : ""}${isAgent ? " is-agent" : ""}${isRole ? " is-role" : ""}`;
  if (!mention.userId || !context.onOpenProfile) {
    return <span className={chipClassName}>{props.text}</span>;
  }
  return (
    <ProfileHoverCard
      userId={mention.userId}
      label={mention.label}
      seed={mention.userId}
      profile={context.profilesByUserId?.[mention.userId] ?? null}
      getAvatarColor={context.getAvatarColor}
      getInitials={context.getInitials}
      currentUserId={context.currentUserId}
      onOpenProfile={context.onOpenProfile}
      onMessageUser={context.onMessageUser}
      triggerClassName="community-mention-trigger"
    >
      <span className={chipClassName}>{props.text}</span>
    </ProfileHoverCard>
  );
}

export type InteractionBodyProps = {
  text: string;
  renderTextWithLinks: (text: string) => ReactNode;
  mentionContext?: InteractionMentionContext;
  // The community's guide wrote it: bold names may become chips.
  fromGuide?: boolean;
};

export function InteractionBody(props: InteractionBodyProps) {
  const text = String(props.text ?? "").trim();
  if (!text) return null;
  const resolvedMentions =
    props.mentionContext && props.mentionContext.mentions.length > 0
      ? resolveMentionsForRendering(props.mentionContext)
      : [];

  const renderContactText = (segment: string): ReactNode =>
    tokenizeChatContactText(segment).map((token, index) => {
      if (token.kind === "text") {
        return <Fragment key={`text:${index}`}>{props.renderTextWithLinks(token.text)}</Fragment>;
      }
      return (
        <a key={`${token.kind}:${index}`} className="chat-link" href={token.href}>
          {token.text}
        </a>
      );
    });

  const renderMentionAwareText = (segment: string): ReactNode => {
    if (resolvedMentions.length === 0 || !props.mentionContext) {
      return renderContactText(segment);
    }
    const segments = splitBodyIntoMentionSegments(segment, resolvedMentions);
    return segments.map((segment, index) =>
      segment.type === "mention" ? (
        <MentionChipSpan
          key={`m:${index}:${segment.mention.key}`}
          text={segment.text}
          mention={segment.mention}
          context={props.mentionContext!}
        />
      ) : (
        <Fragment key={`t:${index}`}>{renderContactText(segment.text)}</Fragment>
      ),
    );
  };

  const renderInline = (segment: string): ReactNode =>
    renderChatInlineMarkdown(segment, {
      renderTextRun: renderMentionAwareText,
      renderFormattedRun: renderMentionAwareText,
      allowLabeledLinks: true,
    });

  const body = (
    <div className="community-interaction-body community-interaction-chat-markdown">
      <ChatBlockMarkdown text={text} renderInline={renderInline} />
    </div>
  );
  return props.fromGuide ? <GuideVoice>{body}</GuideVoice> : body;
}

export function InteractionContent(
  props: InteractionBodyProps & {
    afterBody?: ReactNode;
  },
) {
  return (
    <>
      <InteractionBody
        text={props.text}
        renderTextWithLinks={props.renderTextWithLinks}
        mentionContext={props.mentionContext}
        fromGuide={props.fromGuide}
      />
      <MessageLinkMedia text={props.text} />
      {props.afterBody}
    </>
  );
}

const RASTER_EXT = /\.(png|jpe?g|gif|webp|avif)$/i;
const MIME_BY_EXT: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif" };
let cacheSub: string | null = null;
const imgCache = new Map<string, { url: string; at: number }>();
const imgPending = new Map<string, Promise<string>>();
const imgRefs = new Map<string, number>();

export function isProtectedInlineImageAttachment(
  attachment: Pick<CommunityInteractionAttachment, "protected_download" | "type" | "mime" | "name">,
): boolean {
  if (!attachment.protected_download) return false;
  const mime = String(attachment.mime ?? "").trim().toLowerCase();
  const name = String(attachment.name ?? "").trim().toLowerCase();
  if (mime.includes("svg") || name.endsWith(".svg")) return false;
  return mime.startsWith("image/") || attachment.type === "image" || RASTER_EXT.test(name);
}

function syncProtectedImgCache(nextSub: string | null) {
  if (cacheSub === nextSub) return;
  for (const entry of imgCache.values()) { try { URL.revokeObjectURL(entry.url); } catch { /* ignore */ } }
  imgCache.clear();
  imgPending.clear();
  imgRefs.clear();
  cacheSub = nextSub;
}

function evictUnusedProtectedImages(keepKey?: string) {
  if (imgCache.size <= 160) return;
  const now = Date.now();
  for (const [k, entry] of imgCache.entries()) {
    if (imgCache.size <= 160) break;
    // Never revoke the newly inserted key, any mounted image, or a freshly fetched
    // entry that React has not yet had a tick to pin via its mount effect.
    if (k === keepKey || (imgRefs.get(k) ?? 0) > 0 || now - entry.at < 10_000) continue;
    imgCache.delete(k);
    try { URL.revokeObjectURL(entry.url); } catch { /* ignore */ }
  }
}

function loadProtectedImageUrl(session: unknown, sub: string, attachment: CommunityInteractionAttachment): Promise<string> {
  syncProtectedImgCache(sub);
  const key = `${sub}:${attachment.id}`;
  const hit = imgCache.get(key);
  if (hit) { imgCache.delete(key); imgCache.set(key, hit); return Promise.resolve(hit.url); }
  const inflight = imgPending.get(key);
  if (inflight) return inflight;
  const task = downloadCloudCommunityChatAttachment({ session, attachmentId: attachment.id })
    .then((bytes) => {
      if (cacheSub !== sub) throw new Error("stale");
      const raw = String(attachment.mime || bytes.type || "").trim().toLowerCase();
      const ext = RASTER_EXT.exec(attachment.name)?.[1]?.toLowerCase() ?? "";
      const mime = raw.startsWith("image/") && !raw.includes("svg") ? raw : (MIME_BY_EXT[ext] ?? "image/png");
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      imgCache.set(key, { url, at: Date.now() });
      evictUnusedProtectedImages(key);
      return url;
    })
    .finally(() => { imgPending.delete(key); });
  imgPending.set(key, task);
  return task;
}

// Render a post's non-image protected attachment as an explicit click-to-open download chip.
function ProtectedInteractionAttachment({ attachment, onOpenImage }: {
  attachment: CommunityInteractionAttachment;
  onOpenImage?: (images: CommunityChatMediaImage[], index: number) => void;
}) {
  const scope = useContext(CommunityChannelSessionContext);
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const objectUrl = useRef<string | null>(null);
  useEffect(() => {
    setUrl(null); setBusy(false); setError(null);
    return () => {
      request.current?.abort();
      if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
      objectUrl.current = null;
    };
  }, [scope?.session, scope?.communityId, attachment.id]);
  const open = async () => {
    if (!scope?.session || busy) return;
    const abort = new AbortController(); request.current = abort;
    setBusy(true); setError(null);
    try {
      const bytes = await downloadCloudCommunityChatAttachment({ session: scope.session, attachmentId: attachment.id, signal: abort.signal });
      if (abort.signal.aborted) return;
      const media = /^(image|video|audio)\//.test(attachment.mime ?? "");
      const blob = new Blob([bytes], { type: media ? attachment.mime! : "application/octet-stream" });
      const nextUrl = URL.createObjectURL(blob); objectUrl.current = nextUrl;
      if (media) setUrl(nextUrl);
      else {
        const link = document.createElement("a"); link.href = nextUrl; link.download = attachment.name; link.click();
        URL.revokeObjectURL(nextUrl); objectUrl.current = null;
      }
    } catch { if (!abort.signal.aborted) setError("Attachment unavailable. Check your access and try again."); }
    finally { if (!abort.signal.aborted) setBusy(false); }
  };
  return url ? <InteractionAttachments attachments={[{ ...attachment, protected_download: false, url }]} onOpenImage={onOpenImage} />
    : <div><button className="attachment-item" type="button" disabled={busy || !scope?.session} onClick={() => void open()}>
      <span className="attachment-name">{busy ? "Opening…" : attachment.name}</span></button>{error ? <p role="alert">{error}</p> : null}</div>;
}

// Render a post's attachments: images (including authorized private-channel images) in one grid,
// video/audio as inline players, and any other file as a download chip.
export function InteractionAttachments(props: {
  attachments: CommunityInteractionAttachment[];
  onOpenImage?: (images: CommunityChatMediaImage[], index: number) => void;
}) {
  const scope = useContext(CommunityChannelSessionContext);
  const authSubject = scope?.session ? resolveAuthPresentationIdentity(scope.session as AuthSessionLike) : null;
  const protectedImages = useMemo(() => props.attachments.filter(isProtectedInlineImageAttachment), [props.attachments]);
  const protectedKey = protectedImages.map((a) => a.id).join(",");
  const protectedOther = useMemo(
    () => props.attachments.filter((a) => Boolean(a.protected_download) && !isProtectedInlineImageAttachment(a)),
    [props.attachments],
  );
  const { imageAttachments, videoAttachments, audioAttachments, fileAttachments } = useMemo(
    () => partitionCommunityAttachments(props.attachments.filter((a) => !a.protected_download)),
    [props.attachments],
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [retryNonce, setRetryNonce] = useState(0);
  const readCached = (sub: string | null) => {
    syncProtectedImgCache(sub);
    const hits: Record<string, string> = {};
    if (sub) for (const a of protectedImages) { const hit = imgCache.get(`${sub}:${a.id}`); if (hit) hits[a.id] = hit.url; }
    return hits;
  };
  const [resolvedUrls, setResolvedUrls] = useState<Record<string, string>>(() => readCached(authSubject));
  const [failedIds, setFailedIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setResolvedUrls(readCached(authSubject));
    setFailedIds({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authSubject, protectedKey]);

  // Keep ref-counts on mounted protected image URLs so LRU eviction never revokes an image on screen.
  const resolvedKeys = authSubject
    ? protectedImages.filter((a) => Boolean(resolvedUrls[a.id])).map((a) => `${authSubject}:${a.id}`)
    : [];
  const resolvedKeysSig = resolvedKeys.join(",");
  useEffect(() => {
    if (!resolvedKeys.length) return;
    for (const k of resolvedKeys) imgRefs.set(k, (imgRefs.get(k) ?? 0) + 1);
    return () => {
      for (const k of resolvedKeys) {
        const next = (imgRefs.get(k) ?? 1) - 1;
        if (next <= 0) imgRefs.delete(k);
        else imgRefs.set(k, next);
      }
      evictUnusedProtectedImages();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedKeysSig]);

  useEffect(() => {
    if (visible || !protectedImages.length || !containerRef.current) return;
    if (typeof IntersectionObserver === "undefined") { setVisible(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setVisible(true); observer.disconnect(); }
    }, { rootMargin: "300px 0px" });
    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, [visible, protectedImages.length]);

  useEffect(() => {
    if (!visible || !scope?.session || !authSubject || !protectedImages.length) return;
    let cancelled = false;
    for (const a of protectedImages) {
      if (resolvedUrls[a.id] || failedIds[a.id]) continue;
      void loadProtectedImageUrl(scope.session, authSubject, a).then(
        (url) => { if (!cancelled) setResolvedUrls((p) => (p[a.id] === url ? p : { ...p, [a.id]: url })); },
        () => { if (!cancelled) setFailedIds((p) => (p[a.id] ? p : { ...p, [a.id]: true })); },
      );
    }
    return () => { cancelled = true; };
  }, [visible, scope?.session, authSubject, protectedImages, resolvedUrls, failedIds, retryNonce]);

  if (!imageAttachments.length && !protectedImages.length && !videoAttachments.length && !audioAttachments.length && !fileAttachments.length && !protectedOther.length) {
    return null;
  }

  const openImage = props.onOpenImage ?? ((images: CommunityChatMediaImage[], idx: number) => {
    const target = images[idx]?.fullUrl || images[idx]?.url;
    if (target) window.open(target, "_blank", "noopener,noreferrer");
  });

  const allSlots: Array<{ id: string; name: string; image?: CommunityChatMediaImage; failed?: boolean }> = [
    ...imageAttachments.map((item) => ({
      id: item.attachment.id,
      name: item.name,
      image: { id: item.attachment.id, url: item.url, previewUrl: item.previewUrl, fullUrl: item.fullUrl, name: item.name },
    })),
    ...protectedImages.map((a) => {
      const url = resolvedUrls[a.id];
      return {
        id: a.id,
        name: a.name,
        image: url ? { id: a.id, url, previewUrl: url, fullUrl: url, name: a.name } : undefined,
        failed: Boolean(failedIds[a.id] || !scope?.session),
      };
    }),
  ];
  const loadedImages = allSlots.flatMap((slot) => (slot.image ? [slot.image] : []));
  const allReady = loadedImages.length === allSlots.length;

  return (
    <div ref={containerRef} className="community-interaction-attachments">
      {allSlots.length > 0 ? (
        allReady ? (
          <CommunityChatMediaGrid images={loadedImages} onOpenImage={openImage} />
        ) : (
          <div className={`chat-media-grid count-${Math.min(allSlots.length, 4)}`}>
            {allSlots.map((slot) => {
              if (slot.image) {
                const idx = loadedImages.indexOf(slot.image);
                return (
                  <button key={slot.id} type="button" className="chat-media-item" onClick={() => openImage(loadedImages, Math.max(0, idx))} title={slot.name} aria-label={slot.name}>
                    <img src={slot.image.previewUrl || slot.image.url} alt={slot.name} loading="lazy" />
                  </button>
                );
              }
              return slot.failed ? (
                <button key={slot.id} type="button" className="chat-media-item chat-media-item-error" disabled={!scope?.session} title={slot.name}
                  onClick={() => { setFailedIds((p) => { const n = { ...p }; delete n[slot.id]; return n; }); setRetryNonce((n) => n + 1); }}>
                  <strong>{slot.name}</strong>
                  <span>{scope?.session ? "Couldn't load image · Tap to retry" : "Sign in to view image"}</span>
                </button>
              ) : (
                <div key={slot.id} className="chat-media-item chat-media-item-static chat-media-item-loading" role="status" aria-busy="true" aria-label={`Loading ${slot.name}`} />
              );
            })}
          </div>
        )
      ) : null}
      {protectedOther.map((attachment) => (
        <ProtectedInteractionAttachment key={attachment.id} attachment={attachment} onOpenImage={props.onOpenImage} />
      ))}
      <CommunityChatMediaPlayers videos={videoAttachments} audios={audioAttachments} />
      {fileAttachments.length > 0 ? (
        <div className="attachments-preview chat-attachments-preview">
          {fileAttachments.map((attachment) => {
            const href = typeof attachment.url === "string" && attachment.url.trim() ? attachment.url.trim() : null;
            if (href && safeDocumentUrl(href) && isPdfDocument(attachment.name, attachment.mime)) {
              return <PdfDocumentCard key={attachment.id} url={href} name={attachment.name} />;
            }
            return (
              <button
                key={attachment.id}
                type="button"
                className="attachment-item"
                disabled={!href}
                title={attachment.name}
                onClick={href ? () => window.open(href, "_blank", "noopener,noreferrer") : undefined}
              >
                <span className="attachment-name">{attachment.name}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export type CommunityInteractionFeedListProps = WebCommunityInteractionProjectionProps & {
  showDayDividers?: boolean;
  editing: { type: "root" | "reply"; id: string } | null;
  editText: string;
  onStartEdit: (type: "root" | "reply", id: string, body: string) => void;
  onEditTextChange: (value: string) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
};

export function PendingMessageStatus(props: {
  pending?: "sending" | "failed" | null;
  idempotencyKey?: string | null;
  onRetrySend?: (idempotencyKey: string) => void;
  onDiscardPending?: (idempotencyKey: string) => void;
}) {
  if (props.pending === "sending") {
    return <span className="community-interaction-sending-spinner" role="status" aria-label="Sending message" />;
  }
  if (props.pending === "failed") {
    const key = props.idempotencyKey ?? "";
    return (
      <div className="community-interaction-pending-status is-failed">
        <span>Failed to send.</span>
        <button type="button" onClick={() => key && props.onRetrySend?.(key)}>Retry</button>
        <button type="button" onClick={() => key && props.onDiscardPending?.(key)}>Discard</button>
      </div>
    );
  }
  return null;
}

export function MemberArrivalsRow(props: {
  events: CommunityInteractionFeedListProps["activityEvents"];
  profilesByUserId: Record<string, UserProfile>;
  displayName: (userId: string) => string;
  getAvatarColor: (seed: string) => string;
  getInitials: (value: string) => string;
  currentUserId?: string | null;
  onOpenProfile?: (userId: string) => void;
  onMessageUser?: (userId: string) => void;
  formatChatTime?: (iso: string) => string;
}) {
  const actorIds = Array.from(new Set(
    props.events.map((event) => String(event.actor_user_id ?? "").trim()).filter(Boolean),
  ));
  const latestCreatedAt = props.events[props.events.length - 1]?.created_at ?? null;
  const visibleFaceIds = actorIds.slice(0, 4);
  const overflowCount = Math.max(0, actorIds.length - visibleFaceIds.length);
  const renderNameTrigger = (userId: string) => {
    const name = props.displayName(userId);
    return (
      <ProfileHoverCard
        userId={userId}
        label={name}
        seed={userId}
        profile={props.profilesByUserId[userId] ?? null}
        getAvatarColor={props.getAvatarColor}
        getInitials={props.getInitials}
        currentUserId={props.currentUserId}
        onOpenProfile={props.onOpenProfile}
        onMessageUser={props.onMessageUser}
        triggerClassName="community-interaction-arrival-name"
      >
        <strong>{name}</strong>
      </ProfileHoverCard>
    );
  };
  return (
    <div
      className="community-interaction-member-arrivals"
      title={latestCreatedAt && props.formatChatTime ? props.formatChatTime(latestCreatedAt) : undefined}
    >
      {visibleFaceIds.length > 0 ? (
        <span className="community-interaction-member-arrival-faces">
          {visibleFaceIds.map((userId) => {
            const name = props.displayName(userId);
            return (
              <ProfileHoverCard
                key={userId}
                userId={userId}
                label={name}
                seed={userId}
                profile={props.profilesByUserId[userId] ?? null}
                getAvatarColor={props.getAvatarColor}
                getInitials={props.getInitials}
                currentUserId={props.currentUserId}
                onOpenProfile={props.onOpenProfile}
                onMessageUser={props.onMessageUser}
                className="community-interaction-arrival-avatar"
              />
            );
          })}
          {overflowCount > 0 ? (
            <span className="community-interaction-arrival-overflow">+{overflowCount}</span>
          ) : null}
        </span>
      ) : null}
      <span className="community-interaction-arrival-label">
        {actorIds.length === 0 ? (
          "A new member joined the community"
        ) : actorIds.length === 1 ? (
          <>{renderNameTrigger(actorIds[0]!)} joined the community</>
        ) : actorIds.length === 2 ? (
          <>{renderNameTrigger(actorIds[0]!)} and {renderNameTrigger(actorIds[1]!)} joined the community</>
        ) : (
          <>
            {renderNameTrigger(actorIds[0]!)}, {renderNameTrigger(actorIds[1]!)}, and{" "}
            {actorIds.length - 2} {actorIds.length === 3 ? "other" : "others"} joined the community
          </>
        )}
      </span>
      {latestCreatedAt && props.formatChatTime ? (
        <time className="community-interaction-arrival-time" dateTime={latestCreatedAt}>
          {props.formatChatTime(latestCreatedAt)}
        </time>
      ) : null}
    </div>
  );
}

export function CommunityInteractionFeedList(props: CommunityInteractionFeedListProps) {
  const seenRootIds = useRef<Set<string>>(new Set());
  const rootsLoadedOnce = useRef(false);
  useEffect(() => {
    if (!rootsLoadedOnce.current && props.roots.length === 0 && props.isLoadingRoots) return;
    for (const bundle of props.roots) seenRootIds.current.add(bundle.root.id);
    rootsLoadedOnce.current = true;
  }, [props.roots, props.isLoadingRoots]);
  const editing = props.editing;
  const editText = props.editText;
  const startEdit = props.onStartEdit;
  const setEditText = props.onEditTextChange;
  const saveEdit = props.onSaveEdit;
  const cancelEdit = props.onCancelEdit;
  const unreadBoundary = typeof props.chatLastSeenAt === "number" ? props.chatLastSeenAt : null;
  const firstUnreadRootId = resolveFirstUnreadRootId(props.roots, props.chatLastSeenAt, props.currentUserId);
  const segments = groupInteractionFeed(props.roots, props.activityEvents, Date.now(), { firstUnreadRootId });
  const firstUnreadSegmentKey = firstUnreadRootId
    ? segments.find((segment) => "bundles" in segment && segment.bundles.some((b) => b.root.id === firstUnreadRootId))?.key ?? null
    : null;
  const unreadDivider = <div className="community-interaction-unread-divider"><span>New</span></div>;
  return (
          // Each state is its own element (the keys): the posts are a new
          // box that appears, never the loading line's box stretched.
          props.error && props.roots.length === 0 && props.activityEvents.length === 0 ? (
            <div key="error" className="community-interaction-state" role="alert">
              <div>{props.error}</div>
              <button type="button" onClick={props.onRetryRoots}>
                {props.errorActionLabel ?? "Retry"}
              </button>
            </div>
          ) : props.isLoadingRoots && props.roots.length === 0 && props.activityEvents.length === 0 ? (
            <ChannelFeedSkeleton key="loading" />
          ) : props.roots.length === 0 && props.activityEvents.length === 0 ? (
            <div key="empty" className="community-interaction-empty">
              <MessageSquare size={22} aria-hidden="true" />
              <div>No messages yet</div>
              <span>Say hello. The first message starts the conversation.</span>
            </div>
          ) : (
            <div key="feed" className="community-interaction-feed">
              {props.error ? (
                <div className="community-interaction-refresh-warning" role="status">
                  <span>{props.error}</span>
                  <button type="button" onClick={props.onRetryRoots}>
                    {props.errorActionLabel ?? "Retry"}
                  </button>
                </div>
              ) : null}
              {segments.map((segment) => {
                const dividerBefore = segment.key === firstUnreadSegmentKey ? unreadDivider : null;
                if (segment.type === "day") {
                  if (props.showDayDividers === false) return null;
                  return (
                    <Fragment key={segment.key}>
                      {dividerBefore}
                      <div className="community-interaction-day">
                        <span>{segment.label}</span>
                      </div>
                    </Fragment>
                  );
                }
                if (segment.type === "system") {
                  const body = stripSharedAttachmentSummary(
                    bundleText(segment.bundle.content_blocks, segment.bundle.root.content_summary),
                    segment.bundle.attachments.length > 0,
                  );
                  return (
                    <Fragment key={segment.key}>
                      {dividerBefore}
                      <div className="community-interaction-system">
                        <span>{body}</span>
                      </div>
                    </Fragment>
                  );
                }
                if (segment.type === "member_arrivals") {
                  return (
                    <Fragment key={segment.key}>
                      {dividerBefore}
                      <MemberArrivalsRow
                        events={segment.events}
                        profilesByUserId={props.profilesByUserId}
                        displayName={props.displayName}
                        getAvatarColor={props.getAvatarColor}
                        getInitials={props.getInitials}
                        currentUserId={props.currentUserId}
                        onOpenProfile={props.onOpenProfile}
                        onMessageUser={props.onMessageUser}
                        formatChatTime={props.formatChatTime}
                      />
                    </Fragment>
                  );
                }
                const first = segment.bundles[0]!;
                const label = actorLabel(first.root, props.displayName, props.activeCommunityName);
                const profile = first.root.actor_user_id
                  ? props.profilesByUserId[first.root.actor_user_id] ?? null
                  : null;
                const badge = agentBadgeLabel(first.root.actor_type);
                const chip = kindChipLabel(first.root.kind);
                const isGuide = first.root.actor_type === "community_agent";
                const groupHoverCard = {
                  userId: first.root.actor_user_id,
                  label,
                  seed: first.root.actor_user_id ?? first.root.actor_agent_key ?? first.root.id,
                  profile,
                  getAvatarColor: props.getAvatarColor,
                  getInitials: props.getInitials,
                  currentUserId: props.currentUserId,
                  onOpenProfile: props.onOpenProfile,
                  onMessageUser: props.onMessageUser,
                };
                return (
                  <Fragment key={segment.key}>
                    {dividerBefore}
                    <div className="community-interaction-group" data-actor-type={first.root.actor_type}>
                    <div className="community-interaction-group-gutter">
                      {isGuide ? (
                        <span className="community-interaction-guide-avatar" aria-hidden="true"><Icon name="spark" /></span>
                      ) : (
                        <ProfileHoverCard {...groupHoverCard} />
                      )}
                    </div>
                    <div className="community-interaction-group-body">
                      <div className="community-interaction-meta-row">
                        <ProfileHoverCard {...groupHoverCard} triggerClassName="community-interaction-author-trigger">
                          <span className="community-interaction-author">{label}</span>
                        </ProfileHoverCard>
                        {badge ? <span className="community-interaction-badge">{badge}</span> : null}
                        {hostBadgeLabel(first.root, props.communityOwnerId) ? (
                          <span className="community-interaction-badge is-host">host</span>
                        ) : null}
                        {chip ? <span className="community-interaction-kind">{chip}</span> : null}
                        {first.root.via_ai ? (
                          <span className="community-interaction-kind" title="Posted through their own AI">via AI</span>
                        ) : null}
                        <span>{props.formatChatTime(first.root.created_at)}</span>
                      </div>
                      {segment.bundles.map((bundle, bundleIndex) => {
                        const root = bundle.root;
                        const body = stripSharedAttachmentSummary(
                          bundleText(bundle.content_blocks, root.content_summary),
                          bundle.attachments.length > 0,
                        );
                        const selected = root.id === props.selectedRootId;
                        const threadTypers = (props.typingPresence?.users ?? []).filter(
                          (user) => user.user_id !== props.currentUserId && user.root_id === root.id,
                        );
                        const threadHasUnread = Boolean(
                          unreadBoundary &&
                            root.last_reply_at &&
                            root.last_reply_actor_user_id !== props.currentUserId &&
                            Date.parse(root.last_reply_at) > unreadBoundary,
                        );
                        const hasFooter =
                          root.reply_count > 0 ||
                          root.reaction_summary.length > 0 ||
                          threadTypers.length > 0;
                        const isOwnRoot = Boolean(
                          props.currentUserId && root.actor_user_id && root.actor_user_id === props.currentUserId,
                        );
                        const isEditingRoot = editing?.type === "root" && editing.id === root.id;
                        const isNewRoot = rootsLoadedOnce.current && !seenRootIds.current.has(root.id);
                        const isFirstRoot = root.id === props.roots[0]?.root.id;
                        const firstRootBodyExpansion = isFirstRoot ? props.firstRootBodyExpansion : undefined;
                        return (
                          <div
                            key={root.id}
                            className={`community-interaction-message${selected ? " selected" : ""}${isNewRoot ? " is-new" : ""}${interactionMentionsViewer(bundle.mentions, props.currentUserId, root.actor_user_id) ? " is-self-mentioned" : ""}${bundle.pending ? ` is-pending is-pending-${bundle.pending}` : ""}`}
                          >
                            {bundle.pending ? null : (
                              <MessageActions
                                onReact={(emoji) => props.onToggleReaction?.("root", root.id, emoji)}
                                onReply={() => props.onSelectRoot(root.id)}
                                replyLabel="Reply in thread"
                                onEdit={
                                  isOwnRoot && props.onEditMessage
                                    ? () => startEdit("root", root.id, body)
                                    : undefined
                                }
                                onDelete={
                                  (isOwnRoot || props.canModerateContent) && props.onDeleteMessage
                                    ? () => {
                                        void askInApp({ message: isOwnRoot ? "Delete this message?" : "Remove this message for everyone?", yes: isOwnRoot ? "Delete" : "Remove", no: "Keep", danger: true })
                                          .then((yes) => { if (yes) props.onDeleteMessage?.("root", root.id); });
                                      }
                                    : undefined
                                }
                                onPin={
                                  props.canManagePinnedRoot && props.onSetPinnedRoot
                                    ? () => props.onSetPinnedRoot?.(
                                        props.pinnedRoot?.root.id === root.id ? null : root.id,
                                      )
                                    : undefined
                                }
                                isPinned={props.pinnedRoot?.root.id === root.id}
                              />
                            )}
                            {root.title ? <div className="community-interaction-title">{root.title}</div> : null}
                            {isEditingRoot ? (
                              <EditForm
                                value={editText}
                                onChange={setEditText}
                                onSave={saveEdit}
                                onCancel={cancelEdit}
                              />
                            ) : (
                              <>
                                <div
                                  className={`community-interaction-root-body${
                                    firstRootBodyExpansion && !firstRootBodyExpansion.expanded
                                      ? " is-mobile-collapsed"
                                      : ""
                                  }`}
                                >
                                  <InteractionContent
                                    fromGuide={root.actor_type === "community_agent"}
                                    text={body}
                                    renderTextWithLinks={props.renderTextWithLinks}
                                    mentionContext={{
                                      mentions: bundle.mentions ?? [],
                                      displayName: props.displayName,
                                      profilesByUserId: props.profilesByUserId,
                                      currentUserId: props.currentUserId,
                                      onOpenProfile: props.onOpenProfile,
                                      onMessageUser: props.onMessageUser,
                                      getAvatarColor: props.getAvatarColor,
                                      getInitials: props.getInitials,
                                      communityAgentDisplayName: props.activeCommunityName,
                                    }}
                                    afterBody={(
                                      <InteractionAttachments
                                        attachments={bundle.attachments}
                                        onOpenImage={props.onOpenCommunityChatLightbox}
                                      />
                                    )}
                                  />
                                </div>
                                {firstRootBodyExpansion && !firstRootBodyExpansion.expanded ? (
                                  <button
                                    type="button"
                                    className="community-interaction-root-expand"
                                    aria-expanded={false}
                                    onClick={firstRootBodyExpansion.onToggle}
                                  >
                                    Show more
                                  </button>
                                ) : null}
                                {root.edited_at ? (
                                  <span className="community-interaction-edited">(edited)</span>
                                ) : null}
                                {root.via_ai && bundleIndex > 0 ? (
                                  <span className="community-interaction-edited" title="Posted through their own AI">via AI</span>
                                ) : null}
                              </>
                            )}
                            <PendingMessageStatus
                              pending={bundle.pending}
                              idempotencyKey={root.idempotency_key}
                              onRetrySend={props.onRetrySend}
                              onDiscardPending={props.onDiscardPending}
                            />
                            {hasFooter ? (
                              <div className="community-interaction-footer">
                                <ReactionSummary
                                  rows={root.reaction_summary}
                                  viewerEmojis={root.viewer_emojis}
                                  onToggle={(emoji) => props.onToggleReaction?.("root", root.id, emoji)}
                                />
                                {root.reaction_summary.length > 0 && props.onToggleReaction ? (
                                  <EmojiPickerButton
                                    className="community-interaction-reaction-add"
                                    label="Add reaction"
                                    onPick={(emoji) => props.onToggleReaction?.("root", root.id, emoji)}
                                  />
                                ) : null}
                                {threadTypers.length > 0 ? (
                                  <div className="community-interaction-thread-row">
                                    <ActorAvatar
                                      className="community-interaction-thread-avatar"
                                      label={threadTypers[0]!.display_name || props.displayName(threadTypers[0]!.user_id)}
                                      seed={threadTypers[0]!.user_id}
                                      profile={props.profilesByUserId[threadTypers[0]!.user_id] ?? null}
                                      getAvatarColor={props.getAvatarColor}
                                      getInitials={props.getInitials}
                                    />
                                    <button
                                      type="button"
                                      className="community-interaction-reply-pill is-typing"
                                      onClick={() => props.onSelectRoot(root.id)}
                                    >
                                      <span className="community-interaction-typing-dots" aria-hidden="true">
                                        <span />
                                        <span />
                                        <span />
                                      </span>
                                      <span>typing…</span>
                                    </button>
                                  </div>
                                ) : root.reply_count > 0 ? (
                                  <div className="community-interaction-thread-row">
                                    {(() => {
                                      const replierIds = (
                                        root.recent_reply_actor_user_ids?.length
                                          ? root.recent_reply_actor_user_ids
                                          : root.last_reply_actor_user_id
                                            ? [root.last_reply_actor_user_id]
                                            : []
                                      ).slice(0, 3);
                                      return replierIds.length > 0 ? (
                                        <span className="community-interaction-thread-avatars">
                                          {replierIds.map((replierId) => (
                                            <ActorAvatar
                                              key={replierId}
                                              className="community-interaction-thread-avatar"
                                              label={props.displayName(replierId)}
                                              seed={replierId}
                                              profile={props.profilesByUserId[replierId] ?? null}
                                              getAvatarColor={props.getAvatarColor}
                                              getInitials={props.getInitials}
                                            />
                                          ))}
                                        </span>
                                      ) : null;
                                    })()}
                                    <button
                                      type="button"
                                      className={`community-interaction-reply-pill${threadHasUnread ? " is-unread" : ""}`}
                                      onClick={() => props.onSelectRoot(root.id)}
                                    >
                                      {threadHasUnread ? (
                                        <span className="community-interaction-unread-dot" aria-hidden="true" />
                                      ) : null}
                                      {root.reply_count === 1 ? "1 reply" : `${root.reply_count} replies`}
                                    </button>
                                    {root.last_reply_at ? (
                                      <span className="community-interaction-thread-time">
                                        Last reply {formatRelativeTime(root.last_reply_at)}
                                      </span>
                                    ) : null}
                                  </div>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                    </div>
                  </Fragment>
                );
              })}
            </div>
          )
  );
}
