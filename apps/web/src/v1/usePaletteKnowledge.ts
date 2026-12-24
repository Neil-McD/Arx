import { useMemo } from "react";
import { resolveAuthSubject, type AuthSessionLike } from "../../../../shared/authSession";
import { RESOURCE_DISPLAY_LIMIT } from "../../../../shared/communityClassroom";
import { knowledgeEntries } from "../../../../shared/commandPalette";
import { useLiveQuery } from "../../../../shared/liveQuery";
import type { WebCommunityResource, WebCommunityResourceModule } from "../controllers/useWebCommunityContentController";

export type KnowledgeSearch = {
  session: AuthSessionLike;
  slug: string;
  canManage: boolean;
};

// Share the classroom's authenticated subscriptions and overflow guard. The
// words being typed stay in the browser and never key a network request.
export function usePaletteKnowledge(scope: KnowledgeSearch | undefined, communityId: string | null, enabled: boolean) {
  const subject = scope && resolveAuthSubject(scope.session);
  const args = enabled && subject && communityId
    ? { authSubject: subject, communityId, limit: RESOURCE_DISPLAY_LIMIT + 1 } : null;
  const courses = useLiveQuery<WebCommunityResourceModule[]>(scope?.session, "communityResources:listCommunityResourceModules", args);
  const lessons = useLiveQuery<WebCommunityResource[]>(scope?.session, "communityResources:listCommunityResources", args);
  const active = Boolean(args);
  const slug = scope?.slug;
  const canManage = scope?.canManage;
  return useMemo(() => {
    if (!active || !communityId || !slug) return {};
    if (courses.error || lessons.error) return { message: "Knowledge is unavailable right now." };
    if (!courses.data || !lessons.data) return { message: "Searching Knowledge…" };
    if (courses.data.length > RESOURCE_DISPLAY_LIMIT || lessons.data.length > RESOURCE_DISPLAY_LIMIT)
      return { message: "This community exceeds the Knowledge display limit." };
    return { entries: knowledgeEntries(communityId, slug, Boolean(canManage), courses.data, lessons.data) };
  }, [active, communityId, slug, canManage, courses, lessons]);
}
