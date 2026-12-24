import type { WebAccountMenuProps } from "./WebAccountMenu";
import type {
  CSSProperties,
  MouseEventHandler,
  PointerEventHandler,
  ReactNode,
} from "react";
import type {
  AppPage,
  CommunityTab,
  SettingsGroup,
  SettingsPage,
} from "../../../../shared/appShellNavigation";
import type {
  CommunityPresenceFace,
  CommunityShellCommunity,
} from "../../../../shared/communityTypes";
import type { WebDestination } from "../../../../shared/webAppRouteState";

export type MobileOverlay =
  | "community_selector"
  | "members"
  | null;
export type MobileRootPage = "agent" | "community" | "messages";

// Design v1: the phone's bottom tab is read from the address, never stored.
// Home's address selects Home, Inbox's selects Inbox, anything else the
// community, so Back, Forward and a refresh always agree with the tab.
export function phoneTabForRoute(activePage: AppPage, communityTab: CommunityTab): MobileRootPage {
  if (activePage !== "community") return "community";
  if (communityTab === "agent") return "agent";
  if (communityTab === "inbox") return "messages";
  return "community";
}

export type MobileMemberFace = CommunityPresenceFace;

export type CommunityLike = CommunityShellCommunity;

export type CommunityRailBindings = {
  ref: (node: HTMLButtonElement | null) => void;
  onClickCapture?: MouseEventHandler<HTMLButtonElement>;
  onPointerDown?: PointerEventHandler<HTMLButtonElement>;
  style?: CSSProperties;
};

export type WebDesktopShellHeaderProps = {
  isPublicCommunityFunnel: boolean;
  hasBackTargetSnapshot: boolean;
  backTargetLabel: string | null;
  activePage: AppPage;
  directMessagesButton: ReactNode;
  onBackFromPublicFunnel: () => void;
  onBackFromSettings: () => void;
  onBackToCommunity: () => void;
};

export type WebCommunityShellProps = {
  knowledgeSearch?: import("../v1/usePaletteKnowledge").KnowledgeSearch;
  showMobileShell: boolean;
  showMobileGlobalShell: boolean;
  mobileOverlay: MobileOverlay;
  mobileRootPage: MobileRootPage;
  setMobileOverlay: (value: MobileOverlay) => void;
  onSelectMobileRootPage: (page: MobileRootPage) => void;
  activeCommunity: CommunityLike | null;
  destination: WebDestination;
  communityTab: CommunityTab;
  communityTabIndicators: Partial<Record<CommunityTab, boolean>>;
  communityChannels: Array<{
    id: string;
    slug: string;
    name: string;
    is_general: boolean;
    position: number;
    access_mode?: "all_members" | "restricted";
    is_pod_member?: boolean;
    description?: string | null;
  }>;
  isLoadingCommunityChannels: boolean;
  selectedCommunityChannelSlug: string;
  isInPodRoom?: boolean;
  communityChannelIndicators: Record<string, { chat: boolean; mentions: boolean }>;
  onSelectCommunityChannel: (channel: {
    id: string;
    slug: string;
    name: string;
    is_general: boolean;
    position: number;
  }) => void;
  onCreateCommunityChannel: (name: string, accessMode?: "all_members" | "restricted") => Promise<unknown>;
  isCreatingCommunityChannel: boolean;
  communityChannelCreateError: string | null;
  clearCommunityChannelCreateError: () => void;
  isAtCommunityChannelLimit: boolean;
  maxActiveCommunityChannels: number;
  onReorderCommunityChannels: (orderedChannelIds: string[], movedChannelId: string) => Promise<boolean> | boolean;
  isReorderingCommunityChannels: boolean;
  communityChannelReorderError: string | null;
  clearCommunityChannelReorderError: () => void;
  canViewMembersActiveCommunity: boolean;
  activeCommunityMemberCount: number | null;
  onOpenMembers: () => void;
  canViewActiveCommunitySettings: boolean;
  canManageMembersActiveCommunity: boolean;
  canViewActiveCommunityAnalytics: boolean;
  isLoadingCommunityAccess: boolean;
  /* Visitor lens: tabs render locked instead of hidden. */
  onSelectCommunityTab: (tab: CommunityTab) => void;
  // Opens one pane of the community's settings (design v1: "Your guide").
  onOpenCommunitySettingsPane?: (pane: import("../../../../shared/appShellNavigation").CommunitySettingsPane) => void;
  // The community's owner (the Settings sidebar lists the owner's sections).
  isActiveCommunityOwner?: boolean;
  // Which community settings section is open.
  communitySettingsPane?: import("../../../../shared/appShellNavigation").CommunitySettingsPane;
  onSelectCommunityTabFromMobile: (tab: CommunityTab) => void;
  onCopyCommunityJoinLink: (joinUrl: string) => Promise<void> | void;
  canOpenDirectMessages: boolean;
  directMessagesUnreadCount: number;
  onToggleDirectMessages: () => void;
  isDirectMessagesOpen: boolean;
  onOpenDiscover: () => void;
  onOpenMobileCreateCommunity: () => void;
  communities: CommunityLike[];
  railCommunities: CommunityLike[];
  communityRailAttentionById: Record<string, boolean>;
  isLoadingCommunities: boolean;
  selectedActiveCommunitySlug: string | null;
  onSelectActiveCommunity: (community: CommunityLike) => boolean;
  onOpenCommunityChat: (slug: string) => void;
  onOpenCommunityHome: (slug: string) => void;
  communityInitials: (value: string) => string;
  showDesktopCommunityRail: boolean;
  showDesktopCommunityNav: boolean;
  hasCommunityRailMiddleContent: boolean;
  canReorderCommunities: boolean;
  draggingCommunityId: string | null;
  setCommunityRailListElement: (node: HTMLDivElement | null) => void;
  getCommunityRailItemBindings: (communityId: string) => CommunityRailBindings;
  onOpenCommunityCreateCta: () => void;
  communityCreateCtaLabel: string;
  communityCreateCtaTitle: string;
  onOpenGlobalSettings: () => void;
  // Design system v1's account row (left column). Absent where there is no
  // signed-in account to show.
  account?: WebAccountMenuProps;
};

export type WebSettingsSidebarProps = {
  showMobileSettingsShell: boolean;
  isGlobalSettings: boolean;
  settingsGroup: SettingsGroup;
  onSelectPage: (page: SettingsPage) => void;
};
