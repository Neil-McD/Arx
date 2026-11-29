import { useEffect, useRef } from "react";

import { readRouteDetail, useRouteDetail, writeRouteDetail } from "../../../../shared/routeDetails";
import { buildCommunityHomePath, buildCommunityTabPath } from "../../../../shared/webAppRouteState";
import type { AppPage, CommunityTab } from "../../../../shared/appShellNavigation";
import type { useWebDirectMessagesController } from "./useWebDirectMessagesController";

// Design v1: Inbox is a page of the community (/c/<slug>/inbox, with the open
// conversation as /inbox/<conversation>). It is open exactly while the address
// is Inbox's; opening it goes there; its own close button returns to the page
// it was opened from.
export function useWebInboxRoute(params: {
  directMessages: ReturnType<typeof useWebDirectMessagesController>;
  activePage: AppPage;
  communityTab: CommunityTab;
  communitySlug: string | null;
  navigateTo: (path: string, options?: { replace?: boolean; state?: unknown }) => void;
  openConversationById: (conversationId: string) => void;
}) {
  const { directMessages } = params;
  const isInboxRoute = params.activePage === "community" && params.communityTab === "inbox";
  const isInboxRouteRef = useRef(isInboxRoute);
  isInboxRouteRef.current = isInboxRoute;
  const latest = useRef(params);
  latest.current = params;
  const shownConversationRef = useRef<string | null>(null);
  // The page Inbox was opened from, so closing it goes back there directly,
  // however many conversations were opened in between.
  const openedFromRef = useRef<string | null>(null);
  // Off Inbox nothing is shown, and a later return (Back, a link) was not
  // opened from anywhere.
  if (!isInboxRoute) {
    shownConversationRef.current = null;
    openedFromRef.current = null;
  }

  directMessages.addressRef.current = {
    isOpen: () => isInboxRouteRef.current,
    open: () => {
      if (isInboxRouteRef.current) return true;
      const path = buildCommunityTabPath(latest.current.communitySlug, "inbox");
      if (!path) return false;
      openedFromRef.current = `${window.location.pathname}${window.location.search}`;
      latest.current.navigateTo(path);
      return true;
    },
    close: () => {
      const openedFrom = openedFromRef.current;
      openedFromRef.current = null;
      if (openedFrom) {
        latest.current.navigateTo(openedFrom);
        return;
      }
      // Reached by Back, a link or a refresh: the community's front page,
      // in Inbox's place.
      const path = document.documentElement.dataset.layout === "phone"
        ? buildCommunityHomePath(latest.current.communitySlug)
        : buildCommunityTabPath(latest.current.communitySlug, "chat");
      if (path) latest.current.navigateTo(path, { replace: true });
    },
  };

  // Arriving on Inbox with a conversation in the address (refresh, back, a
  // link): open that one, unless it is the one Inbox already shows. When
  // browser Back drops the conversation back to /inbox, clear our tracker so
  // re-opening the same conversation works cleanly.
  const conversationInAddress = useRouteDetail("conversation");
  useEffect(() => {
    if (!isInboxRoute) return;
    if (!conversationInAddress) {
      shownConversationRef.current = null;
      return;
    }
    if (conversationInAddress === shownConversationRef.current) return;
    latest.current.openConversationById(conversationInAddress);
  }, [isInboxRoute, conversationInAddress]);

  // Inbox's shown conversation goes in the address: on wide desktop the
  // auto-opened first conversation fills in the address with replaceState; on
  // layered narrow/phone views picking a conversation pushes a step so
  // swipe-back / browser Back returns to the Inbox list.
  const onActiveConversationChange = (conversationId: string | null) => {
    // Nothing shown yet is not a close: the address's conversation is on its way.
    if (!conversationId && !shownConversationRef.current) return;
    shownConversationRef.current = conversationId;
    if (!isInboxRouteRef.current) return;
    const inAddress = readRouteDetail("conversation");
    if (conversationId === inAddress) return;
    const isLayeredInbox =
      document.documentElement.dataset.layout === "phone" ||
      (typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches);
    writeRouteDetail("conversation", conversationId, {
      replace: !conversationId || (!inAddress && !isLayeredInbox),
    });
  };

  // Open exactly while the address is Inbox's; in place only when there is no
  // address to use.
  const isOpen = isInboxRoute || directMessages.isOpenInPlace;
  return {
    isInboxRoute,
    isOpen,
    onActiveConversationChange,
    addressConversationId: isInboxRoute ? conversationInAddress : null,
  };
}
