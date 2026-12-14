import { ConvexError } from "convex/values";
import { lessonVideoProvider } from "../shared/videoEmbed";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { communityResourceModuleIsLive, mapCommunityResourceModuleRow, normalizeLessonLinks } from "./communityCore";
import { hydrateCommunityResourceBody } from "./communityResourceContent";
import { COMMUNITY_RESOURCE_DIRECTORY_TOOL_SCAN_LIMIT } from "./communityResourceConstants";
import { visibleCommunityCourses } from "./communityResources";
import { orderedMemberLessons, setMemberLessonDone } from "./communityLessonProgress";
import type { ConnectedMemberActor } from "./connectedAppMemberAccess";
import type { MemberPage } from "./connectedAppMemberPages";
import type { MemberRead } from "./connectedAppMemberRequest";

type Course = Doc<"communityResourceModules">;
type Lesson = Doc<"communityResources">;

export function safeMemberUrl(raw: string | null | undefined) {
  if (!raw || !/^https?:\/\//i.test(raw.trim())) return null;
  try {
    const url = new URL(raw);
    return url.username || url.password ? null : raw.trim();
  } catch { return null; }
}

function lessonVideo(row: Lesson) {
  const url = safeMemberUrl(row.url);
  let provider: string | null = lessonVideoProvider(url);
  if (provider === "wistia") provider = "other";
  if (url && !provider) {
    const { hostname, pathname } = new URL(url);
    if (/(^|\.)(cloudflarestream\.com|videodelivery\.net)$/.test(hostname) && pathname.length > 1) provider = "cloudflare";
    else if (/\.(mp4|webm|mov|m3u8)$/i.test(pathname)) provider = "direct";
  }
  return { video_url: provider ? url : null, video_provider: provider };
}

// No management or draft-preview branch here. Both reads and replays derive
// the complete progress totals from the same ordered, visible lesson set.
export async function memberLearningRead(ctx: QueryCtx, actor: ConnectedMemberActor) {
  const { communityId, userId } = actor;
  const completed = await ctx.db.query("communityLessonProgress")
    .withIndex("by_community_user", q => q.eq("communityId", communityId).eq("userId", userId))
    .take(COMMUNITY_RESOURCE_DIRECTORY_TOOL_SCAN_LIMIT);
  const done = new Set(completed.map(row => row.resourceId));
  async function courseById(raw: string) {
    const id = ctx.db.normalizeId("communityResourceModules", raw);
    const course = id && await ctx.db.get(id);
    if (!course || course.communityId !== communityId || !communityResourceModuleIsLive(course)) {
      throw new ConvexError("resource_not_found");
    }
    return course;
  }
  const lessons = (course: Course) => orderedMemberLessons(ctx, communityId, course._id, COMMUNITY_RESOURCE_DIRECTORY_TOOL_SCAN_LIMIT);
  const totals = (rows: Lesson[]) => ({
    lesson_count: rows.length,
    completed_count: rows.filter(row => done.has(row._id)).length,
    next_lesson_id: rows.find(row => !done.has(row._id))?._id ?? null,
  });
  async function courseDto(course: Course) {
    const [mapped, rows] = await Promise.all([mapCommunityResourceModuleRow(ctx, course), lessons(course)]);
    return { id: course._id, title: course.name, summary: course.descriptionMd ?? null,
      cover_url: safeMemberUrl(mapped.banner_url), ...totals(rows) };
  }
  function summary(row: Lesson, index: number) {
    return { id: row._id, course_id: row.moduleId!, title: row.title,
      order: row.sortOrder ?? index, done: done.has(row._id) };
  }
  async function visibleLesson(raw: string) {
    const id = ctx.db.normalizeId("communityResources", raw);
    const row = id && await ctx.db.get(id);
    if (!row?.moduleId || row.communityId !== communityId) throw new ConvexError("resource_not_found");
    const course = await courseById(row.moduleId);
    const rows = await lessons(course);
    const index = rows.findIndex(lesson => lesson._id === id);
    if (index < 0) throw new ConvexError("resource_not_found");
    return { row, rows, index, course };
  }
  return {
    courseById, visibleLesson, done, totals,
    async read(request: MemberRead, pagination: MemberPage) {
      if (request.route === "courses") {
        return pagination.directory(await visibleCommunityCourses(ctx, communityId), courseDto);
      }
      if (request.route === "lesson") {
        const { row, index } = await visibleLesson(request.target);
        const hydrated = await hydrateCommunityResourceBody(ctx, row);
        const links = normalizeLessonLinks(row.lessonLinks?.filter(link => safeMemberUrl(link.url)))
          .map(link => ({ label: link.title, url: link.url }));
        return { ...summary(row, index), body_md: hydrated?.bodyMd ?? "", ...lessonVideo(row), links };
      }
      const course = await courseById(request.target);
      if (request.route === "course") return courseDto(course);
      const rows = await lessons(course);
      const page = await pagination.directory(rows, async (row, index) => ({
        ...summary(row, index), has_video: Boolean(lessonVideo(row).video_url),
      }));
      return request.route === "progress" ? { ...page, ...totals(rows) } : page;
    },
  };
}

export async function memberLearning(ctx: MutationCtx, actor: ConnectedMemberActor) {
  const { communityId, userId } = actor;
  const reader = await memberLearningRead(ctx, actor);
  return {
    ...reader,
    async setDone(raw: string, value: boolean, replay?: { course_id: string; next_lesson_id: string | null }) {
      const { row, rows, course } = await reader.visibleLesson(raw);
      if (replay) {
        if (course._id !== replay.course_id ||
            (replay.next_lesson_id && !rows.some(item => item._id === replay.next_lesson_id))) {
          throw new ConvexError("resource_not_found");
        }
        return replay;
      }
      await setMemberLessonDone(ctx, { communityId, userId, done: value }, row._id, course._id);
      if (value) reader.done.add(row._id);
      else reader.done.delete(row._id);
      return { lesson_id: row._id, course_id: course._id, done: value, ...reader.totals(rows) };
    },
  };
}
