import { useCallback, useEffect, useMemo, useRef } from "react";

import type {
  UserProfile,
  UserProfileDetail,
} from "../../../../shared/communityTypes";
import { mergeUserProfileEntry } from "../../../../shared/userProfileMerge";
import { shortId } from "../../../../shared/chatUi";
import { useResumeEpochEffect } from "../../../../shared/useResumeEpochEffect";
import type { AuthSession } from "../auth";

type ActorRoot = {
  root: {
    actor_user_id?: string | null;
    on_behalf_of_user_id?: string | null;
    last_reply_actor_user_id?: string | null;
    recent_reply_actor_user_ids?: readonly string[];
  };
  mentions?: readonly { mentioned_user_id?: string | null }[];
};

type ActorReply = {
  reply: {
    actor_user_id?: string | null;
    on_behalf_of_user_id?: string | null;
  };
  mentions?: readonly { mentioned_user_id?: string | null }[];
};

type ActivityActor = {
  actor_user_id?: string | null;
};

type UseWebCommunityProfileHydrationControllerParams = {
  activePage: string;
  canonicalSessionUserId: string | null;
  resumeEpoch: number;
  session: AuthSession | null;
  cloudProfile: UserProfileDetail | null;
  profilesByUserId: Record<string, UserProfile>;
  communityDirectoryMembers: readonly { user_id?: string | null }[];
  communityActivityEvents: readonly ActivityActor[];
  communityInteractionRoots: readonly ActorRoot[];
  communityInteractionPinnedRoot?: ActorRoot | null;
  communityInteractionSelectedRoot?: ActorRoot | null;
  communityInteractionRepliesByRootId: Record<
    string,
    readonly ActorReply[]
  >;
  loadUserProfiles: (
    userIds: string[],
    session: AuthSession,
    options?: { force?: boolean },
  ) => Promise<void>;
};

export function useWebCommunityProfileHydrationController(
  params: UseWebCommunityProfileHydrationControllerParams,
) {
  const sessionRef = useRef(params.session);
  sessionRef.current = params.session;
  const profilesByUserIdRef = useRef(params.profilesByUserId);
  profilesByUserIdRef.current = params.profilesByUserId;
  const visibleProfileIds = useMemo(() => {
    if (params.activePage !== "community") return [] as string[];
    const ids = new Set<string>();
    const addId = (raw: string | null | undefined) => {
      const userId = String(raw ?? "").trim();
      if (userId) ids.add(userId);
    };
    for (const member of params.communityDirectoryMembers) {
      addId(member.user_id);
    }
    const addRoot = (bundle: ActorRoot | null | undefined) => {
      if (!bundle) return;
      addId(bundle.root.actor_user_id);
      addId(bundle.root.on_behalf_of_user_id);
      addId(bundle.root.last_reply_actor_user_id);
      if (bundle.root.recent_reply_actor_user_ids) {
        for (const id of bundle.root.recent_reply_actor_user_ids) addId(id);
      }
      if (bundle.mentions) {
        for (const mention of bundle.mentions) addId(mention.mentioned_user_id);
      }
    };
    for (const bundle of params.communityInteractionRoots) {
      addRoot(bundle);
    }
    addRoot(params.communityInteractionPinnedRoot);
    addRoot(params.communityInteractionSelectedRoot);
    for (const event of params.communityActivityEvents) {
      addId(event.actor_user_id);
    }
    for (
      const replies of Object.values(
        params.communityInteractionRepliesByRootId,
      )
    ) {
      for (const bundle of replies) {
        addId(bundle.reply.actor_user_id);
        addId(bundle.reply.on_behalf_of_user_id);
        if (bundle.mentions) {
          for (const mention of bundle.mentions) addId(mention.mentioned_user_id);
        }
      }
    }
    if (params.canonicalSessionUserId) ids.delete(params.canonicalSessionUserId);
    return Array.from(ids).sort();
  }, [
    params.activePage,
    params.canonicalSessionUserId,
    params.communityDirectoryMembers,
    params.communityActivityEvents,
    params.communityInteractionPinnedRoot,
    params.communityInteractionRepliesByRootId,
    params.communityInteractionRoots,
    params.communityInteractionSelectedRoot,
  ]);
  const visibleProfileIdsKey = visibleProfileIds.join("\u0000");
  const stableVisibleProfileIds = useMemo(
    () => (visibleProfileIdsKey ? visibleProfileIdsKey.split("\u0000") : []),
    [visibleProfileIdsKey],
  );

  const profilesByUserId = useMemo(() => {
    const userId = params.canonicalSessionUserId;
    const cloudProfile = params.cloudProfile;
    if (!userId || !cloudProfile) return params.profilesByUserId;
    const existing = params.profilesByUserId[userId] ?? undefined;
    const cloudHasAvatar = Boolean(
      cloudProfile.avatar_storage_id || cloudProfile.avatar_url,
    );
    const mergedSelf = mergeUserProfileEntry<UserProfile>(existing, {
      user_id: userId,
      display_name:
        cloudProfile.display_name ?? existing?.display_name ?? null,
      handle: cloudProfile.handle ?? null,
      normalized_handle: cloudProfile.normalized_handle ?? null,
      bio: cloudProfile.bio ?? existing?.bio ?? null,
      social_links:
        cloudProfile.social_links ?? existing?.social_links ?? null,
      avatar_url: cloudProfile.avatar_url,
      avatar_storage_id:
        cloudProfile.avatar_storage_id,
      avatar_focus_x: cloudHasAvatar
        ? cloudProfile.avatar_focus_x ?? 0.5
        : existing?.avatar_focus_x ?? 0.5,
      avatar_focus_y: cloudHasAvatar
        ? cloudProfile.avatar_focus_y ?? 0.5
        : existing?.avatar_focus_y ?? 0.5,
      avatar_zoom: cloudHasAvatar
        ? cloudProfile.avatar_zoom ?? 1
        : existing?.avatar_zoom ?? 1,
    });
    if (
      existing &&
      existing.display_name === mergedSelf.display_name &&
      existing.handle === mergedSelf.handle &&
      existing.normalized_handle === mergedSelf.normalized_handle &&
      existing.bio === mergedSelf.bio &&
      existing.avatar_url === mergedSelf.avatar_url &&
      existing.avatar_storage_id === mergedSelf.avatar_storage_id &&
      existing.avatar_focus_x === mergedSelf.avatar_focus_x &&
      existing.avatar_focus_y === mergedSelf.avatar_focus_y &&
      existing.avatar_zoom === mergedSelf.avatar_zoom &&
      existing.social_links === mergedSelf.social_links
    ) {
      return params.profilesByUserId;
    }
    return {
      ...params.profilesByUserId,
      [userId]: mergedSelf,
    } satisfies Record<string, UserProfile>;
  }, [
    params.canonicalSessionUserId,
    params.cloudProfile,
    params.profilesByUserId,
  ]);

  const displayName = useCallback(
    (userId: string): string => {
      const remoteName =
        profilesByUserId[userId]?.display_name?.trim();
      if (remoteName) return remoteName;
      if (
        params.canonicalSessionUserId &&
        userId === params.canonicalSessionUserId
      ) {
        const sessionDisplayName = String(
          params.session?.user?.displayName ?? "",
        ).trim();
        if (sessionDisplayName) return sessionDisplayName;
      }
      return shortId(
        userId,
        params.canonicalSessionUserId ?? undefined,
        params.session?.user?.email ?? undefined,
      );
    },
    [
      params.canonicalSessionUserId,
      params.session?.user?.displayName,
      params.session?.user?.email,
      profilesByUserId,
    ],
  );

  useEffect(() => {
    if (!params.canonicalSessionUserId || !sessionRef.current || stableVisibleProfileIds.length === 0) return;
    const currentSession = sessionRef.current;
    if (!currentSession) return;
    const missingIds = stableVisibleProfileIds.filter((userId) => !profilesByUserIdRef.current[userId]);
    if (missingIds.length === 0) return;
    void params.loadUserProfiles(missingIds, currentSession);
  }, [
    params.loadUserProfiles,
    params.canonicalSessionUserId,
    stableVisibleProfileIds,
  ]);

  useResumeEpochEffect(params.resumeEpoch, () => {
    const currentSession = sessionRef.current;
    if (!params.canonicalSessionUserId || !currentSession || stableVisibleProfileIds.length === 0) return;
    void params.loadUserProfiles(stableVisibleProfileIds, currentSession, {
      force: true,
    });
  });

  return { profilesByUserId, displayName };
}
