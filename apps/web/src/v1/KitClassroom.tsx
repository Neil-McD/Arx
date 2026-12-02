// Design system v1: Knowledge as a classroom, in the mock's markup
// (docs/design/hifi-mock, Knowledge). The library: ask, continue where you
// left off, and the courses as cards with progress, in pages. An open course:
// its lesson, Mark done and Next, with the outline in the right column. Under
// the shelf, one list of notes, files and links (KitKnowledgeList); a note
// opens in the right column. A host opens who has started a course from its
// "started · finished" line; the people take the lessons' place in the panel.
import { courseProgressWord } from "../../../../shared/communityMemberWords";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { registerMobilePageBack, usePageHeaderEnd } from "../components/CommunityPageHeader";
import { goToMembersPage, useRouteDetail, writeRouteDetail } from "../../../../shared/routeDetails";
import {
  isPlainLeftClick,
  navigateInternalPolynetPath,
  resolveInternalPolynetPath,
} from "../../../../shared/internalPolynetLink";
import { briefAge } from "../../../../shared/communityBriefs";
import {
  fetchCourseProgressPeople,
  fetchCourseProgressSummary,
  fetchMyLessonProgress,
  setMyLessonDone,
  type CourseProgressPeople,
  type CourseProgressPerson,
  type CourseProgressSummary,
} from "../../../../shared/cloudCommunityClassroomGateway";
import {
  createCommunityNote,
  deleteCommunityNote,
  fetchCommunityNotes,
  fetchNoteSources,
  undoLearnedNote,
  updateCommunityNote,
  type CommunityNoteView,
} from "../../../../shared/cloudCommunityNotesGateway";
import { getCloudCommunityHomeSnapshot } from "../../../../shared/cloudCommunityAdminGateway";
import { downloadCloudLessonFile, uploadCloudLessonFile } from "../../../../shared/cloudCommunityChatGateway";
import { courseLessons, courseProgress, lessonEnd, pageOf, coursePath, shelfPageSize, shelfStart } from "../../../../shared/communityClassroom";
import { StableFramedMedia } from "../../../../shared/StableFramedMedia";
import type { CommunityResource, CommunityResourceModule } from "../components/communityResourcesContracts";
import { askGuide, openGuideFromSearch } from "../components/guideSearch";
import { WebCommunityResourceViewerContent } from "../components/WebCommunityResourceViewerContent";
import { CourseCatalogSkeleton } from "../components/WebLoadingSkeleton";
import { brainHasContent } from "../../../../shared/communityBrain";
import { PanelBrain, useBrainMap } from "./KitBrain";
import { BriefPart, usePlaceBriefRead } from "./KitBrief";
import { resolveAuthSubject, type AuthSessionLike } from "../../../../shared/authSession";
import { useLiveAnswer } from "../../../../shared/liveQuery";
import { NoteForm, OpenNote } from "./KitKnowledgeNotes";
import { PanelAction, PanelLine, PanelPart, usePanelSettled } from "./KitPanel";
import { KitLessonEditor, lessonFileFacts, lessonLinkPlace, type LessonFile, type LessonPatch } from "./KitLessonEditor";
import { cx, Icon, KitApp, Rail, TextLink, useMinWidth } from "./kit";
import { KitCourseInline, StatsButton, type CourseEditPatch } from "./KitCourseEdit";
import { useDragOrder } from "./useDragOrder";
import { askInApp } from "../../../../shared/inAppConfirm";
import { recallKnowledgeRail, rememberKnowledgeRail, shouldReserveKnowledgeRail } from "../../../../shared/channelRowsMemory";
import { KitKnowledgeAddButtons, KitKnowledgeList, type KnowledgeAddResult } from "./KitKnowledgeList";
import { KitCallsShelfCard, useCallLibrary } from "./KitKnowledgeCalls";
import { useCommunityAgentOn } from "../controllers/communityAgentOn";

const DEFAULT_SHELF_SIZE = shelfPageSize(0);
function initialShelfSize(): number {
  if (typeof window === "undefined") return DEFAULT_SHELF_SIZE;
  return shelfPageSize(Math.max(320, window.innerWidth - 580));
}

// The shelf's order after one book moves one place; null when it can't.
export function courseOrderAfterMove(ids: string[], index: number, by: -1 | 1): string[] | null {
  const to = index + by;
  if (index < 0 || index >= ids.length || to < 0 || to >= ids.length) return null;
  const next = ids.slice();
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

// A person's line under their name in a course's people: how far, the last
// lesson they marked done and when; or that they finished, and when.
export function courseProgressPersonLine(person: Pick<CourseProgressPerson, "done" | "of" | "last_lesson" | "last_done_at" | "finished">, now: number): string {
  const when = briefAge(person.last_done_at, now);
  if (person.finished) return when ? `Finished · ${when}` : "Finished";
  return [`${person.done} of ${person.of}`, person.last_lesson ? `last: ${person.last_lesson}` : "", when].filter(Boolean).join(" · ");
}

// Under the people when there are more than are shown.
export function courseProgressMoreLine(shown: number, more: number): string | null {
  return more > 0 ? `Showing the ${shown} most in need of a look. ${more} more ${more === 1 ? "has" : "have"} started.` : null;
}

// Members are told plainly that their host sees their progress.
export const HOST_SEES_PROGRESS = "Your host can see which lessons you've finished.";

// A course without a cover gets one of three soft tints, the same one every
// time (from its id), so a shelf never reads as a row of empty boxes.
const COVER_TINTS = ["c2", "c3", "c4"] as const;
function coverTint(id: string): (typeof COVER_TINTS)[number] {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
  return COVER_TINTS[hash % COVER_TINTS.length];
}

export function CourseCover(props: { course: CommunityResourceModule; extra?: string; loading?: "eager" | "lazy" }) {
  const className = cx("kcover", props.extra ?? "", props.course.banner_url ? "" : coverTint(props.course.id));
  if (!props.course.banner_url) {
    return (
      <span className={className}>
        <Icon name="book" />
      </span>
    );
  }
  return (
    <StableFramedMedia
      className={className}
      imageUrl={props.course.banner_url}
      frame={{
        focusX: props.course.banner_focus_x,
        focusY: props.course.banner_focus_y,
        zoom: props.course.banner_zoom,
      }}
      alt=""
      loading={props.loading ?? "lazy"}
      aria-hidden
    />
  );
}

function firstLine(markdown: string | null): string {
  const line = String(markdown ?? "").split("\n").map((part) => part.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
  return line.length > 110 ? `${line.slice(0, 107)}…` : line;
}

// What a host most needs to hear: drafts members can't see come first.
function hostLead(courses: CommunityResourceModule[], learning: number): string {
  if (courses.length === 0) return "Start with one course.";
  const drafts = courses.filter((course) => course.module_status === "draft");
  if (drafts.length === courses.length) return courses.length === 1 ? `${courses[0].name} is a draft. Members can't see it yet.` : "None of your courses is published yet.";
  if (drafts.length === 1) return `${drafts[0].name} is a draft. Members can't see it yet.`;
  if (drafts.length > 1) return `${drafts.length} courses are drafts. Members can't see them yet.`;
  if (learning > 0) return `Members have started ${learning} ${learning === 1 ? "course" : "courses"} between them.`;
  return "Your courses are ready for members.";
}

// Six dots: something you can pick up.
function GripDots() {
  return <svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true"><circle cx="2.5" cy="3" r="1.3" /><circle cx="7.5" cy="3" r="1.3" /><circle cx="2.5" cy="8" r="1.3" /><circle cx="7.5" cy="8" r="1.3" /><circle cx="2.5" cy="13" r="1.3" /><circle cx="7.5" cy="13" r="1.3" /></svg>;
}

export function KitClassroom(props: {
  communityId: string;
  communityName: string;
  session: unknown;
  modules: CommunityResourceModule[];
  resources: CommunityResource[];
  loaded: boolean;
  // Hosts (and never under "View as a member").
  canManage: boolean;
  // A course asked for by its address, or null.
  openCourseId: string | null;
  onOpenCourse: (moduleId: string | null) => void;
  // Calls, the first card on the shelf: opens the calls like a course.
  onOpenCalls?: () => void;
  // "What your guide knows": the builders' list of what the guide answers
  // from. The page's header belongs to the caller, so it holds this.
  guideMemoryOpen?: boolean;
  onOpenGuideMemory?: (open: boolean) => void;
  // The community brain: the map of what the community knows.
  onOpenBrain?: () => void;
  // Makes a draft course with these lessons and opens it (hosts).
  onCreateCourse?: (name: string, lessons: string[]) => Promise<KnowledgeAddResult>;
  // Files and links the guide was given: read the failed ones again, or take
  // one away (hosts).
  onRetrySources?: () => Promise<KnowledgeAddResult>;
  onRemoveSource?: (resourceId: string) => Promise<void>;
  // The shelf's order, as members see it (hosts).
  onReorderCourses?: (moduleIds: string[]) => Promise<boolean> | boolean;
  // A course's own tools (hosts): change its name, description and cover in
  // the page, and delete it while it is still a draft.
  onSaveCourse?: (moduleId: string, patch: CourseEditPatch) => Promise<KnowledgeAddResult>;
  onDeleteCourse?: (moduleId: string) => Promise<KnowledgeAddResult>;
  // Publish a course to members, or take it back to a draft (hosts).
  onSetCourseStatus?: (moduleId: string, status: "draft" | "live") => Promise<unknown>;
  // Hosts hand Polynet links and files to read.
  onAddSources?: (input: { links: string[]; files: File[] }) => Promise<KnowledgeAddResult>;
  // Hosts write lessons in place.
  lessonEditing: {
    save: (resourceId: string, patch: LessonPatch) => Promise<void>;
    addLesson: (moduleId: string) => Promise<string | null>;
    reorder: (moduleId: string, resourceIds: string[]) => Promise<void>;
    remove: (resourceId: string) => Promise<void>;
    // Puts a lesson at the end of another course.
    move?: (resourceId: string, moduleId: string) => Promise<void>;
  } | null;
  // Told when the open lesson has unsaved changes, so the page's own way
  // back can ask before dropping them.
  onLessonDirtyChange?: (dirty: boolean) => void;
  renderRail: (rail: ReactNode) => ReactNode;
}) {
  const [doneAt, setDoneAt] = useState<Map<string, string>>(() => new Map());
  const [progressLoaded, setProgressLoaded] = useState(false);
  const [summary, setSummary] = useState<CourseProgressSummary[]>([]);
  const [notes, setNotes] = useState<CommunityNoteView[]>([]);
  // Live: it changes when a builder's notes do.
  const { map: brain, settled: brainSettled } = useBrainMap(props.session, props.communityId, null);
  const [canWriteNotes, setCanWriteNotes] = useState(false);
  // The notes read has answered (so it is known whether this person writes notes).
  const [notesAnswered, setNotesAnswered] = useState(false);
  const [lessonId, setLessonId] = useState<string | null>(null);
  const [shelfPage, setShelfPage] = useState(0);
  const [shelfSize, setShelfSize] = useState(initialShelfSize);
  const [shelfGridEl, setShelfGridEl] = useState<HTMLDivElement | null>(null);
  // Calls are the first card on the shelf (hosts see it before the first call).
  const callLibrary = useCallLibrary(props.onOpenCalls ? props.session : null, props.communityId);
  const shelfCalls = (callLibrary.library?.calls ?? []).filter((call) => props.canManage || call.visibility !== "hosts_only");
  const callsCard = props.onOpenCalls && callLibrary.library && (shelfCalls.length > 0 || props.canManage)
    ? <KitCallsShelfCard communityName={props.communityName} calls={shelfCalls} onOpen={props.onOpenCalls} />
    : null;
  useEffect(() => {
    if (!shelfGridEl) return;
    const sync = (width: number) => {
      const next = shelfPageSize(width);
      setShelfSize((prev) => (prev === next ? prev : next));
    };
    sync(shelfGridEl.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? shelfGridEl.getBoundingClientRect().width;
      sync(width);
    });
    observer.observe(shelfGridEl);
    return () => observer.disconnect();
  }, [shelfGridEl]);
  // title: what a new note starts with (a question waiting on an answer).
  const [note, setNote] = useState<{ slug: string | null; mode: "read" | "edit" | "new"; title?: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [editingLessonId, setEditingLessonId] = useState<string | null>(null);
  // The host's lesson page is always editable; these are its unsaved changes.
  const lessonDirtyRef = useRef(false);
  const { onLessonDirtyChange } = props;
  const noteLessonDirty = useCallback((dirty: boolean) => { lessonDirtyRef.current = dirty; onLessonDirtyChange?.(dirty); }, [onLessonDirtyChange]);
  const [movingCourse, setMovingCourse] = useState(false);
  const [deletingCourse, setDeletingCourse] = useState(false);
  const [renamingLesson, setRenamingLesson] = useState<{ id: string; title: string } | null>(null);
  const [courseError, setCourseError] = useState<string | null>(null);
  useEffect(() => { setCourseError(null); }, [props.openCourseId]);
  const editingTools = props.canManage ? props.lessonEditing : null;
  // A lesson's file is fetched through the signed-in route (the server asks
  // again whether this person may read the lesson) and saved under its name.
  const [fileBusy, setFileBusy] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const downloadLessonFile = async (file: LessonFile) => {
    if (fileBusy) return;
    setFileBusy(file.id);
    setFileError(null);
    try {
      const bytes = await downloadCloudLessonFile({ session: props.session, fileId: file.id });
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = file.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch {
      setFileError("That file couldn't be downloaded. It may have been removed, or you no longer have access.");
    } finally {
      setFileBusy(null);
    }
  };
  // Questions members asked in channels that nobody answered (the owner's
  // brief already finds them): where Knowledge is thin.
  const [waiting, setWaiting] = useState<Array<{ author: string; channel: string; text: string; hoursAgo: number }>>([]);
  // "New course": a name, then the draft opens for its lessons.
  // A new course is made at once, as a draft, and opens with the cursor in
  // its name (Nov 17: no form to fill in first).
  const [creatingCourse, setCreatingCourse] = useState(false);
  const [newCourseError, setNewCourseError] = useState<string | null>(null);
  const renameNextCourseRef = useRef(false);
  const [namingCourseId, setNamingCourseId] = useState<string | null>(null);
  const newCourse = async () => {
    if (creatingCourse || !props.onCreateCourse) return;
    setCreatingCourse(true);
    setNewCourseError(null);
    renameNextCourseRef.current = true;
    try {
      const result = await props.onCreateCourse("Untitled course", []);
      if (!result.ok) { renameNextCourseRef.current = false; setNewCourseError(result.message); }
    } catch { renameNextCourseRef.current = false; setNewCourseError("The course couldn't be made. Try again."); } finally { setCreatingCourse(false); }
  };
  useEffect(() => {
    if (!props.canManage) { setWaiting([]); return; }
    let cancelled = false;
    getCloudCommunityHomeSnapshot({ session: props.session, communityId: props.communityId })
      .then((snapshot) => { if (!cancelled) setWaiting(snapshot?.unanswered ?? []); })
      // Only the owner may read the brief's facts; others go without this part.
      .catch(() => { if (!cancelled) setWaiting([]); });
    return () => { cancelled = true; };
  }, [props.session, props.communityId, props.canManage]);
  const [publishing, setPublishing] = useState(false);
  const setCourseStatus = async (moduleId: string, status: "draft" | "live") => {
    if (!props.onSetCourseStatus || publishing) return;
    setPublishing(true);
    try { await props.onSetCourseStatus(moduleId, status); } finally { setPublishing(false); }
  };
  // Asking Knowledge is the guide's; a community without it doesn't offer it.
  const agentOn = useCommunityAgentOn();
  const { brief, settled: briefSettled } = usePlaceBriefRead(props.session, props.communityId, null, agentOn);
  // Layout before data: the right column draws as one piece once its parts
  // have answered, so no part is drawn and then pushed down by one above it.
  const shelfSettled = usePanelSettled(briefSettled && brainSettled && progressLoaded);

  const [now] = useState(Date.now);

  const loadProgress = useCallback(async () => {
    try {
      const rows = await fetchMyLessonProgress({ session: props.session, communityId: props.communityId });
      setDoneAt(new Map(rows.map((row) => [row.resource_id, row.completed_at])));
    } catch { /* The page works without progress; marking a lesson retries. */ }
    setProgressLoaded(true);
  }, [props.session, props.communityId]);
  const loadNotes = useCallback(async () => {
    try {
      const view = await fetchCommunityNotes({ session: props.session, communityId: props.communityId, limit: 50 });
      setNotes(view.notes);
      setCanWriteNotes(view.can_manage && props.canManage);
    } catch { /* The right column goes without notes. */ } finally { setNotesAnswered(true); }
  }, [props.session, props.communityId, props.canManage]);
  useEffect(() => { void loadProgress(); void loadNotes(); }, [loadProgress, loadNotes]);
  // Live (shared/liveQuery.ts): a note a builder adds or changes elsewhere
  // shows without a reload.
  const notesSubject = props.session ? resolveAuthSubject(props.session as AuthSessionLike) : null;
  useLiveAnswer<{ can_manage: boolean; notes: CommunityNoteView[] }>(props.session, "communityNotes:listCommunityNotes",
    notesSubject ? { authSubject: notesSubject, communityId: props.communityId, limit: 50 } : null,
    (view) => { setNotes(view.notes); setCanWriteNotes(view.can_manage && props.canManage); setNotesAnswered(true); });
  // Started and finished depend on which lessons exist, so they're read again
  // when a host adds or deletes one.
  const lessonSetKey = props.resources.map((resource) => resource.id).join(",");
  useEffect(() => {
    if (!props.canManage) { setSummary([]); return; }
    let cancelled = false;
    fetchCourseProgressSummary({ session: props.session, communityId: props.communityId })
      .then((rows) => { if (!cancelled) setSummary(rows); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [props.session, props.communityId, props.canManage, lessonSetKey]);

  // Members see live courses; hosts see drafts too, marked.
  const courses = useMemo(() => props.modules
    .filter((module) => !module.is_virtual && (props.canManage || module.module_status === "live"))
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((course) => ({ course, lessons: courseLessons(props.resources, course.id) })), [props.modules, props.resources, props.canManage]);
  const done = useMemo(() => new Set(doneAt.keys()), [doneAt]);
  const open = courses.find((entry) => entry.course.id === props.openCourseId) ?? null;
  // The new course has opened with its name ready to type over: once only.
  // It also opens with its first lesson already there, ready to write.
  useEffect(() => {
    if (!open) return;
    const fresh = renameNextCourseRef.current;
    renameNextCourseRef.current = false;
    // Its name stays ready to type over until the host has named it, however
    // the page is redrawn around it while the first lesson arrives.
    setNamingCourseId(fresh ? open.course.id : null);
    const tools = props.canManage ? props.lessonEditing : null;
    if (!fresh || !tools || open.lessons.length > 0) return;
    const courseId = open.course.id;
    void tools.addLesson(courseId).then((id) => { if (id && wantLesson(courseId, id)) chooseLesson(id); }).catch(() => undefined);
  }, [open?.course.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const summaryBy = useMemo(() => new Map(summary.map((row) => [row.module_id, row])), [summary]);

  // Who has started a course (hosts): opened from its "started · finished"
  // line. Read when opened and again when lessons change, like the counts.
  const [peopleFor, setPeopleFor] = useState<string | null>(null);
  const [people, setPeople] = useState<CourseProgressPeople | { module_id: string; failed: true } | null>(null);
  const peopleCourse = open && props.canManage && peopleFor === open.course.id ? open.course.id : null;
  useEffect(() => {
    if (!peopleCourse) return;
    let cancelled = false;
    fetchCourseProgressPeople({ session: props.session, communityId: props.communityId, moduleId: peopleCourse })
      .then((view) => { if (!cancelled) setPeople(view); })
      .catch(() => { if (!cancelled) setPeople({ module_id: peopleCourse, failed: true }); });
    return () => { cancelled = true; };
  }, [props.session, props.communityId, peopleCourse, lessonSetKey]);

  // Opening a course lands on its next lesson (or the first). Progress may
  // arrive after the course does: a lesson picked for the reader is picked
  // again then, but one the reader chose stays.
  const autoLessonRef = useRef<string | null>(null);
  const wantedLessonRef = useRef<string | null>(null);
  // A lesson being added belongs to the course it was added to: if the host
  // has gone to another course by the time it arrives, it is not followed.
  const wantedCourseRef = useRef<string | null>(null);
  const openCourseIdRef = useRef<string | null>(null);
  openCourseIdRef.current = props.openCourseId ?? null;
  const wantLesson = (courseId: string, id: string) => {
    if (openCourseIdRef.current !== courseId) return false;
    wantedLessonRef.current = id;
    wantedCourseRef.current = courseId;
    return true;
  };
  // The lesson you're on is part of the address (/resources/<course>/<lesson>):
  // a refresh, the back button and a link open it.
  const routeLesson = useRouteDetail("lesson");
  useEffect(() => {
    if (!open) { setLessonId(null); autoLessonRef.current = null; return; }
    // A lesson just added is where the host is going: it is opened as soon as
    // it arrives in the list, and nothing else is chosen meanwhile.
    if (wantedLessonRef.current && wantedCourseRef.current !== open.course.id) wantedLessonRef.current = null;
    const wanted = wantedLessonRef.current;
    if (wanted) {
      if (!open.lessons.some((lesson) => lesson.id === wanted)) return;
      wantedLessonRef.current = null;
      autoLessonRef.current = null;
      if (lessonId !== wanted) setLessonId(wanted);
      return;
    }
    // The course can arrive before its lessons: wait for them before choosing.
    if (routeLesson && !props.loaded) return;
    // A lesson in the address that this page chose itself is not a request:
    // when your progress arrives, the next unfinished lesson is chosen again.
    if (routeLesson && routeLesson !== autoLessonRef.current && open.lessons.some((lesson) => lesson.id === routeLesson)) {
      if (lessonId !== routeLesson) { autoLessonRef.current = null; setLessonId(routeLesson); }
      return;
    }
    if (lessonId && lessonId !== autoLessonRef.current && open.lessons.some((lesson) => lesson.id === lessonId)) return;
    const next = courseProgress(open.lessons, done).nextLessonId ?? open.lessons[0]?.id ?? null;
    autoLessonRef.current = next;
    setLessonId(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open?.course.id, open?.lessons.length, progressLoaded, props.loaded, routeLesson]);

  // A lesson you choose is never "picked for you", so the back button can
  // return to the one that was.
  const chooseLesson = (id: string | null) => { autoLessonRef.current = null; setLessonId(id); };
  // Picking another lesson with unsaved changes asks first.
  const pickLesson = async (id: string) => {
    if (id === lessonId) return;
    if (lessonDirtyRef.current && !(await askInApp({ message: "Leave this lesson without saving your changes?", yes: "Discard changes", no: "Keep editing", danger: true }))) return;
    setEditingLessonId(null);
    chooseLesson(id);
  };

  // The lesson you chose goes in the address as a step you can go back from;
  // one picked for you only fills it in.
  useEffect(() => {
    if (!open || !props.loaded || !lessonId || lessonId === routeLesson) return;
    if (!open.lessons.some((entry) => entry.id === lessonId)) return;
    writeRouteDetail("lesson", lessonId, { replace: !routeLesson || lessonId === autoLessonRef.current });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lessonId, open?.course.id, props.loaded]);

  const mark = async (resourceId: string, value: boolean) => {
    if (saving) return;
    setSaving(true);
    try {
      await setMyLessonDone({ session: props.session, communityId: props.communityId, resourceId, done: value });
      setDoneAt((current) => {
        const next = new Map(current);
        if (value) next.set(resourceId, new Date().toISOString()); else next.delete(resourceId);
        return next;
      });
    } finally {
      setSaving(false);
    }
  };

  const openNote = note?.slug ? notes.find((entry) => entry.slug === note.slug) ?? null : null;
  const openNoteSlug = openNote?.slug ?? null;
  const loadOpenNoteSources = useCallback(
    () => fetchNoteSources({ session: props.session, communityId: props.communityId, slug: openNoteSlug ?? "" }),
    [props.session, props.communityId, openNoteSlug],
  );
  // Files and links the guide was given to read (builders only).
  const guideSources = props.canManage ? props.resources.filter((resource) => resource.resource_role === "source") : [];
  const sourceFailed = (source: CommunityResource) => (source as { source_ingestion_status?: string }).source_ingestion_status === "failed";
  const inGuideMemory = Boolean(props.guideMemoryOpen && canWriteNotes && !open);
  // ---------- the right column
  const noteRail = note ? (
    <>
      <button type="button" className={cx("kback")} onClick={() => setNote(null)}><Icon name="back" />Back</button>
      {note.mode === "new" && canWriteNotes ? (
        <NoteForm key={`new:${note.title ?? ""}`} isNew title={note.title ?? ""} text="" submitLabel="Save note" onCancel={() => setNote(null)}
          onSubmit={async (title, text) => {
            const created = await createCommunityNote({ session: props.session, communityId: props.communityId, title, text });
            await loadNotes();
            setNote({ slug: created.slug, mode: "read" });
          }} />
      ) : openNote && note.mode === "edit" && canWriteNotes ? (
        <NoteForm key={openNote.slug} title={openNote.title} text={openNote.body_md} submitLabel="Save changes" onCancel={() => setNote({ slug: openNote.slug, mode: "read" })}
          onSubmit={async (title, text) => {
            const slug = openNote.slug;
            await updateCommunityNote({ session: props.session, communityId: props.communityId, slug, title, text });
            await loadNotes();
            setNote({ slug, mode: "read" });
          }} />
      ) : openNote ? (
        <OpenNote note={openNote} now={now} canManage={canWriteNotes} related={[]} onOpen={() => undefined}
          onEdit={() => setNote({ slug: openNote.slug, mode: "edit" })}
          onDelete={async () => {
            await deleteCommunityNote({ session: props.session, communityId: props.communityId, slug: openNote.slug });
            setNote(null);
            await loadNotes();
          }}
          loadSources={loadOpenNoteSources}
          onUndo={async () => {
            const undone = await undoLearnedNote({ session: props.session, communityId: props.communityId, slug: openNote.slug });
            if (undone === "removed") setNote(null);
            await loadNotes();
          }} />
      ) : null}
    </>
  ) : null;

  // The shelf's right column (mock: "Right panels, second pass"): the
  // guide's brief; the next thing (a member's next lesson; for a builder, a
  // question nobody answered, to teach); what the community knows; what it
  // learned lately; and, for a builder, who is learning what.
  const liveCourses = courses.filter((entry) => entry.course.module_status === "live");
  const lessonCount = courses.reduce((sum, entry) => sum + entry.lessons.length, 0);
  const shelfParts: ReactNode[] = [
    brief ? <BriefPart key="brief" brief={brief} now={now} /> : null,
    // A member's next lesson is the open step on the page itself, so the
    // panel does not say it a second time.
    canWriteNotes && waiting.length ? (
      <PanelPart key="next" label="Waiting on an answer" fact={String(waiting.length)}>
        {waiting.slice(0, 2).map((question, index) => (
          <PanelLine key={`${question.author}:${index}`}
            action={<PanelAction onClick={() => setNote({ slug: null, mode: "new", title: question.text.replace(/\s+/g, " ").trim().slice(0, 120) })}>Teach</PanelAction>}>
            <span title={`${question.author} in #${question.channel}`}>“{question.text}”</span>
          </PanelLine>
        ))}
      </PanelPart>
    ) : null,
    // Nothing in the brain and no unread files: hide for members, but keep the
    // community brain entry reachable for hosts so empty communities can add notes & files.
    brain && (brainHasContent(brain) || guideSources.some(sourceFailed) || (props.canManage && Boolean(props.onOpenBrain))) ? (
      <PanelBrain key="brain" map={brain} now={now} onOpen={props.onOpenBrain}>
        {guideSources.some(sourceFailed) ? <PanelLine fact={String(guideSources.filter(sourceFailed).length)}>Files it couldn't read</PanelLine> : null}
        {props.canManage && !brainHasContent(brain) && !guideSources.some(sourceFailed) ? (
          <PanelLine>Add notes, links, or files for your guide.</PanelLine>
        ) : null}
      </PanelBrain>
    ) : null,
    props.canManage && liveCourses.length ? (
      <PanelPart key="learning" label="Learning">
        {liveCourses.slice(0, 5).map(({ course }) => {
          const row = summaryBy.get(course.id);
          return <PanelLine key={course.id} fact={row ? `${row.started} started · ${row.finished} finished` : null}
            action={row?.started ? <PanelAction label={`Who has started ${course.name}`} onClick={() => { setPeopleFor(course.id); props.onOpenCourse(course.id); }}>Who</PanelAction> : null}>{course.name}</PanelLine>;
        })}
      </PanelPart>
    ) : null,
  ].filter(Boolean);
  const shelfRail = shelfSettled && shelfParts.length ? <>{shelfParts}</> : null;
  const rememberedShelfRail = useMemo(
    () => recallKnowledgeRail(props.communityId, props.canManage),
    [props.communityId, props.canManage],
  );
  useEffect(() => {
    if (!shelfSettled) return;
    rememberKnowledgeRail(props.communityId, props.canManage, shelfParts.length > 0);
  }, [props.communityId, props.canManage, shelfSettled, shelfParts.length]);

  // Courses are put in order by dragging a card by its grip.
  const courseDrag = useDragOrder(courses.map((entry) => entry.course.id), (ids) => {
    if (!props.onReorderCourses || movingCourse) return;
    setMovingCourse(true);
    void Promise.resolve(props.onReorderCourses(ids)).finally(() => setMovingCourse(false));
  }, cx("klift"));
  const moveCourse = async (index: number, by: -1 | 1) => {
    const ids = courseOrderAfterMove(courses.map((entry) => entry.course.id), index, by);
    if (!ids || !props.onReorderCourses || movingCourse) return;
    setMovingCourse(true);
    try { await props.onReorderCourses(ids); } finally { setMovingCourse(false); }
  };

  const deleteCourse = async () => {
    if (!open || !props.onDeleteCourse || deletingCourse) return;
    const count = open.lessons.length;
    const yes = await askInApp({
      message: `Delete "${open.course.name}"${count ? ` and its ${count} ${count === 1 ? "lesson" : "lessons"}` : ""}? This can't be undone.`,
      yes: "Delete course", no: "Keep", danger: true,
    });
    if (!yes) return;
    setDeletingCourse(true);
    setCourseError(null);
    try {
      const result = await props.onDeleteCourse(open.course.id);
      if (result.ok) props.onOpenCourse(null); else setCourseError(result.message);
    } finally {
      setDeletingCourse(false);
    }
  };

  // A host's tools for the open course: in the page's header (above the
  // lesson where there is no header). What is rarely used sits in one menu.
  const headerToolbar = usePageHeaderEnd();
  // A menu closes when anything else is clicked, and on Escape.
  const closeWhenLeft = (event: { currentTarget: HTMLDetailsElement }) => {
    const menu = event.currentTarget;
    if (!menu.open) return;
    const close = (leaving: Event) => {
      if (leaving instanceof KeyboardEvent ? leaving.key !== "Escape" : menu.contains(leaving.target as Node)) return;
      menu.open = false;
      document.removeEventListener("pointerdown", close, true);
      document.removeEventListener("keydown", close, true);
    };
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("keydown", close, true);
  };
  const closeMenu = (event: { currentTarget: HTMLElement }) => { const menu = event.currentTarget.closest("details"); if (menu) menu.open = false; };
  const isDraft = open?.course.module_status === "draft";
  const courseTools = open && props.canManage ? (
    <>
      {/* One switch publishes the course or takes it back to a draft. Just the
          switch and the word (Neil, Nov 17): what each state means is in its tooltip. */}
      {props.onSetCourseStatus ? (
        <button type="button" role="switch" aria-checked={!isDraft} aria-label="Published" className={cx("kswitch", isDraft ? "" : "on")}
          disabled={publishing || (isDraft && open.lessons.length === 0)}
          title={isDraft ? (open.lessons.length === 0 ? "Write a lesson first" : "Publish: members will see this course") : "Unpublish: back to a draft only hosts see"}
          onClick={() => void setCourseStatus(open.course.id, isDraft ? "live" : "draft")}>
          <i aria-hidden="true" />{isDraft ? "Unpublished" : "Published"}
        </button>
      ) : <span className={cx("tag", isDraft ? "" : "live")}>{isDraft ? "Draft · only hosts see it" : "Published"}</span>}
      {/* Only a draft can be deleted: taking a live course away from members is Unpublish, on purpose, first. */}
      {props.onDeleteCourse && isDraft ? (
        <details className={cx("kmore")} onToggle={closeWhenLeft}>
          <summary className={cx("btn sm")} aria-label="More course actions"><Icon name="more" /></summary>
          <div className={cx("kmore-menu")} role="menu">
            <button type="button" role="menuitem" className={cx("no")} disabled={deletingCourse} onClick={(event) => { closeMenu(event); void deleteCourse(); }}>{deletingCourse ? "Deleting" : "Delete course"}</button>
          </div>
        </details>
      ) : null}
    </>
  ) : null;
  const openProgress = open ? courseProgress(open.lessons, done) : null;
  // Lessons are put in order by dragging one by its grip (Move up and Move
  // down stay in each row's menu, for the keyboard).
  const lessonDrag = useDragOrder(open?.lessons.map((lesson) => lesson.id) ?? [], (ids) => { if (open && editingTools) void editingTools.reorder(open.course.id, ids); }, cx("klift"));
  // A lesson leaves this course (moved, or deleted after one question); the
  // page lands on its neighbour.
  const afterLessonLeft = (id: string) => {
    if (!open || id !== lessonId) return;
    const at = open.lessons.findIndex((entry) => entry.id === id);
    chooseLesson(open.lessons[at + 1]?.id ?? open.lessons[at - 1]?.id ?? null);
  };
  const moveLesson = async (id: string, courseId: string) => {
    if (!editingTools?.move) return;
    if (id === lessonId && lessonDirtyRef.current && !(await askInApp({ message: "Move this lesson without saving your changes?", yes: "Discard and move", no: "Keep editing", danger: true }))) return;
    try { await editingTools.move(id, courseId); afterLessonLeft(id); } catch { setCourseError("The lesson couldn't be moved. Try again."); }
  };
  const removeLesson = async (id: string, title: string) => {
    if (!editingTools) return;
    if (!(await askInApp({ message: `Delete "${title}"? This can't be undone.`, yes: "Delete lesson", no: "Keep", danger: true }))) return;
    try { await editingTools.remove(id); afterLessonLeft(id); } catch { setCourseError("The lesson couldn't be deleted. Try again."); }
  };
  // Rename, from a lesson's menu: the open lesson's title is on the page, so
  // the cursor goes there; any other is renamed in its row.
  const startRenamingLesson = (lesson: CommunityResource) => {
    if (lesson.id === lessonId) {
      const title = document.querySelector<HTMLInputElement>("input.kit-lesson-title");
      if (title) { title.focus(); title.select(); return; }
    }
    setRenamingLesson({ id: lesson.id, title: lesson.title });
  };
  const renameLesson = async (lesson: CommunityResource) => {
    const next = renamingLesson?.id === lesson.id ? renamingLesson.title.trim() : "";
    setRenamingLesson(null);
    if (!editingTools || !next || next === lesson.title) return;
    try { await editingTools.save(lesson.id, { title: next.slice(0, 160), url: lesson.url ?? null, body_md: lesson.body_md ?? "" }); } catch { setCourseError("The lesson couldn't be renamed. Try again."); }
  };
  // The course's lessons: pick one, and for a host put them in order.
  const displayedLessons = open
    ? lessonDrag.order.map((id) => open.lessons.find((entry) => entry.id === id)).filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    : [];
  const displayedLessonIds = displayedLessons.map((entry) => entry.id);
  const lessonList = open ? (
    <div className={cx("klrows")}>
      {displayedLessons.map((lesson, index) => (
        <div key={lesson.id} className={cx("kl-row", editingTools && "host", lesson.id === lessonId && "on", lessonDrag.held === lesson.id && "gap")} {...(editingTools ? lessonDrag.item(lesson.id) : null)}>
          {/* Held by its grip and dropped where it should go; the arrow keys move it one place. */}
          {editingTools ? (
            <button type="button" className={cx("kgrip")} title="Drag to reorder" aria-label={`Move ${lesson.title}. Drag, or use the arrow keys.`}
              onKeyDown={(event) => {
                const by = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
                const ids = open.lessons.map((entry) => entry.id);
                const at = ids.indexOf(lesson.id);
                if (!by || at + by < 0 || at + by >= ids.length) return;
                event.preventDefault();
                [ids[at + by], ids[at]] = [ids[at], ids[at + by]];
                void editingTools.reorder(open.course.id, ids);
              }}
              {...lessonDrag.grip(lesson.id)}><GripDots /></button>
          ) : null}
          {renamingLesson?.id === lesson.id ? (
            <span className={cx("kl")}>
              <span className={cx("kdot", done.has(lesson.id) ? "done" : "")}>{done.has(lesson.id) ? <Icon name="check" /> : null}</span>
              <input className={cx("kinline-input")} value={renamingLesson.title} autoFocus maxLength={160} aria-label="Lesson title"
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => setRenamingLesson({ id: lesson.id, title: event.target.value })}
                onBlur={() => void renameLesson(lesson)}
                onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); } else if (event.key === "Escape") { event.stopPropagation(); setRenamingLesson(null); } }} />
            </span>
          ) : (
          <button type="button" className={cx("kl", lesson.id === lessonId && "on", done.has(lesson.id) && "d")} aria-current={lesson.id === lessonId ? "true" : undefined}
            onClick={() => void pickLesson(lesson.id)}>
            <span className={cx("kdot", done.has(lesson.id) ? "done" : lesson.id === lessonId ? "now" : "")}>{done.has(lesson.id) ? <Icon name="check" /> : null}</span>
            <span className={cx("kl-t")}>{lesson.title}</span>
          </button>
          )}
          {editingTools ? (
            <details className={cx("kl-menu")} onToggle={closeWhenLeft}>
              <summary aria-label={`More for ${lesson.title}`}><Icon name="more" /></summary>
              <div role="menu">
                <button type="button" role="menuitem" onClick={(event) => { closeMenu(event); startRenamingLesson(lesson); }}><Icon name="pen" />Rename</button>
                {displayedLessonIds.length > 1 && index > 0 ? (
                  <button type="button" role="menuitem" onClick={(event) => {
                    closeMenu(event);
                    const next = courseOrderAfterMove(displayedLessonIds, index, -1);
                    if (next) void editingTools.reorder(open.course.id, next);
                  }}><Icon name="back" />Move up</button>
                ) : null}
                {displayedLessonIds.length > 1 && index < displayedLessonIds.length - 1 ? (
                  <button type="button" role="menuitem" onClick={(event) => {
                    closeMenu(event);
                    const next = courseOrderAfterMove(displayedLessonIds, index, 1);
                    if (next) void editingTools.reorder(open.course.id, next);
                  }}><Icon name="arrow" />Move down</button>
                ) : null}
                {editingTools.move ? courses.filter((entry) => entry.course.id !== open.course.id).map((entry) => (
                  <button key={entry.course.id} type="button" role="menuitem" onClick={(event) => { closeMenu(event); void moveLesson(lesson.id, entry.course.id); }}><Icon name="arrow" /><span>Move to {entry.course.name}</span></button>
                )) : null}
                <button type="button" role="menuitem" className={cx("no")} onClick={(event) => { closeMenu(event); void removeLesson(lesson.id, lesson.title); }}><Icon name="trash" />Delete lesson</button>
              </div>
            </details>
          ) : null}
        </div>
      ))}
    </div>
  ) : null;
  // Under the list: a host adds a lesson; a member asks the guide about this one.
  const lessonListFoot = open ? (editingTools ? (
    <button type="button" className={cx("klist-foot")} onClick={async () => {
      const courseId = open.course.id;
      const id = await editingTools.addLesson(courseId);
      if (id && wantLesson(courseId, id)) { setEditingLessonId(id); chooseLesson(id); }
    }}><Icon name="plus" />Add a lesson</button>
  ) : agentOn ? (
    <button type="button" className={cx("klist-foot", "guide")} onClick={() => openGuideFromSearch()}><Icon name="spark" />Ask about this lesson</button>
  ) : null) : null;
  const courseProgressWords = open && openProgress ? (props.canManage
    ? `${summaryBy.get(open.course.id)?.started ?? 0} started · ${summaryBy.get(open.course.id)?.finished ?? 0} finished`
    : `${openProgress.done} of ${openProgress.total} done`) : "";
  // A course's people, in the lessons' rows: the stuck first. Drawn once the
  // read has answered, under the course's top, so nothing above it moves.
  const peopleView = peopleCourse && people && people.module_id === peopleCourse ? ("failed" in people ? "failed" : people) : null;
  const moreLine = peopleView && peopleView !== "failed" ? courseProgressMoreLine(peopleView.people.length, peopleView.more) : null;
  const peopleList = peopleCourse ? (
    <>
      <div className={cx("klrows")} aria-label="Who has started this course">
        {peopleView === "failed" ? <p className={cx("kpeople-note")}>Who has started couldn't be read. Try again.</p>
          : peopleView && peopleView.people.length === 0 ? <p className={cx("kpeople-note")}>Nobody has started this yet.</p>
          : peopleView ? peopleView.people.map((person) => (
            <button key={person.member_key} type="button" className={cx("kl", person.finished && "d")} title={`Open ${person.name} in Members`}
              onClick={() => goToMembersPage(person.member_key)}>
              <span className={cx("kdot", person.finished ? "done" : "")}>{person.finished ? <Icon name="check" /> : null}</span>
              <span className={cx("kpeople-who")}>
                <span>{person.name}</span>
                <span className={cx("kpeople-sub")}>{courseProgressPersonLine(person, now)}</span>
              </span>
            </button>
          )) : null}
        {moreLine ? <p className={cx("kpeople-note")}>{moreLine}</p> : null}
      </div>
      <button type="button" className={cx("klist-foot")} onClick={() => setPeopleFor(null)}><Icon name="back" />Back to the lessons</button>
    </>
  ) : null;
  const togglePeople = open && props.canManage ? () => setPeopleFor(peopleCourse ? null : open.course.id) : undefined;
  // The floating lesson panel: the course, how far along, its lessons.
  // The top of the lesson panel: the course's cover, name and where things
  // stand. A host changes them here, in place.
  const lessonPanelTop = open && openProgress ? (
      <div className={cx("klist-top")}>
        {props.canManage && props.onSaveCourse ? (
          <KitCourseInline key={open.course.id} course={open.course} stats={courseProgressWords} onOpenStats={togglePeople} statsOpen={Boolean(peopleCourse)} startRenaming={renameNextCourseRef.current || namingCourseId === open.course.id} onRenameEnd={() => setNamingCourseId(null)}
            coverClassName={cx("kcover", "klist-cover", open.course.banner_url ? "" : "knocover")}
            onSave={(patch) => props.onSaveCourse!(open.course.id, patch)} />
        ) : (
          <>
            <CourseCover course={open.course} extra="klist-cover" loading="eager" />
            <span><b>{open.course.name}</b><em>{togglePeople ? <StatsButton stats={courseProgressWords} open={Boolean(peopleCourse)} onClick={togglePeople} /> : courseProgressWords}</em></span>
          </>
        )}
      </div>
  ) : null;
  const lessonPanel = open && openProgress ? (
    <>
      {lessonPanelTop}
      {props.canManage ? null : <div className={cx("bar", "kbar")}><i style={{ width: `${openProgress.percent}%` }} /></div>}
      {peopleList ?? <>{lessonList}{lessonListFoot}</>}
    </>
  ) : null;

  // The right column is a note you picked or, on the shelf, the fast read of
  // Knowledge: the brief, what's next, what the community knows and what it
  // learned lately. A course has no right column: its lessons sit beside the
  // lesson, on its left.
  const railBody = noteRail ?? (open || inGuideMemory ? null : shelfRail);
  const rail = railBody ? (
    <KitApp view="know" host={props.canManage} part="rail" className="kit-page-rail">
      <Rail index={2} label="Knowledge">{railBody}</Rail>
    </KitApp>
  ) : null;

  // ---------- the page
  // Below 1024px there is no right column (design-v1.css), so a picked note
  // takes the page's place. A course's lessons sit beside the lesson where
  // there is room for both (1200px), and under it where there is not.
  const wide = useMinWidth(1024);
  const roomForList = useMinWidth(1200);
  const noteLayerOpen = Boolean(!wide && noteRail);
  useEffect(() => {
    if (!noteLayerOpen) return;
    return registerMobilePageBack(() => setNote(null));
  }, [noteLayerOpen]);
  let page: ReactNode;
  if (!wide && noteRail) {
    page = <div className={cx("page")} style={{ padding: 0, overflow: "visible" }}><div className={cx("evlayer")} style={{ marginTop: 0 }}>{noteRail}</div></div>;
  } else if (inGuideMemory) {
    // Builders only: everything the guide answers from. Members never get
    // this list (the server doesn't send it to them either).
    page = (
      <div className={cx("page")} style={{ padding: 0, overflow: "visible" }}>
        <p className={cx("sub")} style={{ margin: 0 }}>Your guide answers from this. Members never see the list.</p>
        <KitKnowledgeAddButtons onNewNote={canWriteNotes ? () => setNote({ slug: null, mode: "new" }) : undefined}
          onAddSources={props.canManage ? props.onAddSources : undefined} />
        <KitKnowledgeList notes={notes} now={now} sources={guideSources} onOpenNote={(slug) => setNote({ slug, mode: "read" })}
          onRetrySources={props.onRetrySources} onRemoveSource={props.onRemoveSource} />
        {notes.length === 0 && guideSources.length === 0 ? <p className={cx("sub")} style={{ marginTop: 20 }}>Nothing yet. Add a note, a link or a file, and what gets answered in channels is saved here on its own.</p> : null}
      </div>
    );
  } else if (open) {
    const index = open.lessons.findIndex((entry) => entry.id === lessonId);
    const lesson = index >= 0 ? open.lessons[index] : null;
    const next = index >= 0 ? open.lessons[index + 1] ?? null : null;
    const previous = index > 0 ? open.lessons[index - 1] : null;
    // A member's end of the lesson: the next lesson, or (every lesson done)
    // the finish and the course the shelf would start them on next.
    const end = lesson && !props.canManage ? lessonEnd(courses, open.course.id, lesson.id, done) : null;
    const finished = end?.kind === "finished" ? end : null;
    // Marking this one done finishes the course: the page stays to say so.
    const finishesCourse = lesson && !done.has(lesson.id) && !props.canManage
      ? lessonEnd(courses, open.course.id, lesson.id, new Set([...done, lesson.id])).kind === "finished"
      : false;
    const goOn = finished?.nextCourse ?? null;
    // A list of one lesson is noise; a host still needs it, to add the second.
    const listWorthShowing = open.lessons.length > 1 || (Boolean(editingTools) && open.lessons.length > 0);
    const listBeside = roomForList && listWorthShowing;

    page = (
      <div className={cx("page")} style={{ padding: 0, overflow: "visible" }}>
        {courseTools && headerToolbar ? createPortal(<KitApp view="know" host part="flow" className="kit-header-end"><div className={cx("ktools", "head")}>{courseTools}</div></KitApp>, headerToolbar) : null}
        {courseTools && !headerToolbar ? <div className={`knowledge-course-tools-inline ${cx("ktools")}`}>{courseTools}</div> : null}
        {courseError ? <p className={cx("sub")} role="alert" style={{ color: "var(--bad)", maxWidth: 1216, margin: "12px auto 0" }}>{courseError}</p> : null}
        <div className={`knowledge-course-cols ${cx("kcols", listBeside && "two")}`}>
        {listBeside ? <aside className={cx("klist")} aria-label="Lessons">{lessonPanel}</aside> : null}
        <div className={cx("kmainc")}>
        {/* Where the panel is not beside the lesson (a narrow window, a phone, a
            course with no lessons yet), a host still changes the course here. */}
        {/* A phone included: who has started opens here, under the course's top. */}
        {props.canManage && !listBeside && lessonPanelTop ? <div className={cx("klist", "solo")}>{lessonPanelTop}{peopleList}</div> : null}
        {/* No room beside the lesson (a phone, a narrow window): the same panel folds above it. */}
        {!listBeside && listWorthShowing ? (
          <details className={cx("kfold")}>
            <summary>Lessons<em>{courseProgressWords}</em></summary>
            {lessonList}
            {lessonListFoot}
          </details>
        ) : null}
        {lesson && editingTools ? (
          // For a host the lesson page is the editor: no edit mode.
          <>
          <KitLessonEditor key={lesson.id} resource={lesson} focusTitle={editingLessonId === lesson.id}
            onDirtyChange={noteLessonDirty}
            onUploadFile={(file) => uploadCloudLessonFile({ session: props.session, resourceId: lesson.id, file })}
            onDownloadFile={(file) => void downloadLessonFile(file)}
            onSave={async (patch) => { await editingTools.save(lesson.id, patch); setEditingLessonId(null); }} />
          {fileError ? <p className={cx("sub")} role="alert" style={{ color: "var(--bad)" }}>{fileError}</p> : null}
          </>
        ) : lesson ? (
          <div className={`kit-lesson ${cx("klesson")}`}>
            {/* Drawn after the video (design-v1.css orders the lesson's parts). "Lesson 1 of 1" says nothing. */}
            <div className={`kit-lesson-facts ${cx("lab")}`}>{open.lessons.length > 1 ? `Lesson ${index + 1} of ${open.lessons.length}` : ""}{open.course.module_status === "draft" ? `${open.lessons.length > 1 ? " · " : ""}Draft course` : ""}</div>
            <div className="kit-lesson-body"><WebCommunityResourceViewerContent resource={lesson} /></div>
            {lesson.lesson_links?.length || lesson.lesson_files?.length ? (
              <div className={`kit-lesson-after ${cx("kres")}`}>
                <span className={cx("lab")}>Resources for this lesson</span>
                {(lesson.lesson_links ?? []).map((link) => {
                  const internalPath = resolveInternalPolynetPath(link.url);
                  if (internalPath) {
                    return (
                      <a
                        key={link.url}
                        className={cx("kresrow", "klink")}
                        href={internalPath}
                        onClick={(event) => {
                          if (!isPlainLeftClick(event)) return;
                          event.preventDefault();
                          navigateInternalPolynetPath(internalPath);
                        }}
                      >
                        <Icon name="link" /><span><b>{link.title}</b><em>{lessonLinkPlace(link)}</em></span><Icon name="arrow" />
                      </a>
                    );
                  }
                  return (
                    <a key={link.url} className={cx("kresrow", "klink")} href={link.url} target="_blank" rel="noreferrer noopener">
                      <Icon name="link" /><span><b>{link.title}</b><em>{lessonLinkPlace(link)}</em></span><Icon name="arrow" />
                    </a>
                  );
                })}
                {(lesson.lesson_files ?? []).map((file) => (
                  <button key={file.id} type="button" className={cx("kresrow", "klink")} disabled={fileBusy === file.id}
                    aria-label={`Download ${file.title}`} onClick={() => void downloadLessonFile(file)}>
                    <Icon name="file" /><span><b>{file.title}</b><em>{fileBusy === file.id ? "Downloading…" : lessonFileFacts(file)}</em></span><Icon name="down" />
                  </button>
                ))}
                {fileError ? <p className={cx("sub")} role="alert">{fileError}</p> : null}
              </div>
            ) : null}
            {/* One way forward, with what it leads to. Back to the shelf is the header's arrow. */}
            {/* A host on the last (or only) lesson has nothing to do here: no bar. */}
            {props.canManage && !next && !previous ? null : (
            <div className={`kit-lesson-after ${cx("kfinish", open.lessons.length > 1 ? "" : "bare")}`}>
              {finished ? (
                // The course is done: said once, calmly, where "Up next" was.
                <div className={cx("kfinish-next")} role="status">
                  <span>Finished</span>
                  <b>You finished {open.course.name}.</b>
                </div>
              ) : open.lessons.length > 1 ? (
                <div className={cx("kfinish-next")}>
                  <span>{next ? "Up next" : "Last lesson in this course"}</span>
                  <b>{next ? next.title : `You're at the end of ${open.course.name}`}</b>
                </div>
              ) : <span className={cx("kfinish-next")} />}
              {previous ? <button type="button" className={cx("btn", "txt")} onClick={() => chooseLesson(previous.id)}><Icon name="back" />Previous</button> : null}
              {agentOn && !listBeside && !editingTools ? <button type="button" className={cx("btn", "txt")} onClick={() => openGuideFromSearch()}><Icon name="spark" />Ask about this lesson</button> : null}
              {props.canManage ? (
                next ? <button type="button" className={cx("btn", "lg")} onClick={() => chooseLesson(next.id)}>Next lesson <Icon name="arrow" /></button> : null
              ) : done.has(lesson.id) ? (
                <>
                  <button type="button" className={cx("kisdone")} aria-pressed title="Done. Click to undo." disabled={saving} onClick={() => void mark(lesson.id, false)}><Icon name="check" />Done</button>
                  {finished ? (
                    // One way on: the next course the shelf would start them on, or back to the shelf.
                    goOn ? (
                      <button type="button" className={cx("btn go", "lg")} onClick={() => { props.onOpenCourse(goOn.course.id); if (goOn.nextLesson) chooseLesson(goOn.nextLesson.id); }}>
                        {goOn.done > 0 ? "Continue" : "Start"} {goOn.course.name} <Icon name="arrow" />
                      </button>
                    ) : <button type="button" className={cx("btn go", "lg")} onClick={() => props.onOpenCourse(null)}>Back to Knowledge</button>
                  ) : next ? <button type="button" className={cx("btn go", "lg")} onClick={() => chooseLesson(next.id)}>Next lesson <Icon name="arrow" /></button> : null}
                </>
              ) : (
                <button type="button" className={cx("btn go", "lg")} disabled={saving} onClick={async () => { await mark(lesson.id, true); if (next && !finishesCourse) chooseLesson(next.id); }}>
                  <Icon name="check" />{next && !finishesCourse ? "Mark done and continue" : "Mark done"}
                </button>
              )}
            </div>
            )}
          </div>
        ) : (
          <div style={{ marginTop: 24 }}>
            <p className={cx("lead")} style={{ marginTop: 0 }}>{agentOn ? <span className={cx("aura")}><Icon name="spark" /></span> : null}{props.canManage ? "This course has no lessons yet." : "This course is being written."}</p>
            {editingTools ? (
              <button type="button" className={cx("btn go")} style={{ marginTop: 18 }} onClick={async () => {
                const courseId = open.course.id;
                const id = await editingTools.addLesson(courseId);
                if (id && wantLesson(courseId, id)) { setEditingLessonId(id); chooseLesson(id); }
              }}><Icon name="plus" />Write the first lesson</button>
            ) : null}
          </div>
        )}
        </div>
        </div>
      </div>
    );
  } else {
    // Size each shelf page to complete rows for the current grid width so wide
    // screens fill cleanly without leaving half-empty space after a single row.
    // While a card is in the air the shelf is drawn in the order it would be left in.
    const shelf = pageOf(courseDrag.order.map((id) => courses.find((entry) => entry.course.id === id)).filter((entry): entry is NonNullable<typeof entry> => Boolean(entry)), shelfPage, shelfSize);
    const learning = summary.reduce((total, row) => total + row.started, 0);
    // A member is shown where they are first (the first unfinished course,
    // in the host's order), then every course. Nothing is locked.
    const start = props.canManage ? null : shelfStart(coursePath(courses, done));
    const here = start?.kind === "course" ? start.step : null;
    const hereAt = start?.kind === "course" ? start.index : -1;
    const reserveShelfRail = wide && shouldReserveKnowledgeRail({
      canManage: props.canManage,
      remembered: rememberedShelfRail,
      settled: shelfSettled,
      hasContent: shelfParts.length > 0,
    });
    page = (
      <div className={`knowledge-shelf ${cx("page")}`} data-reserve-rail={reserveShelfRail ? "true" : undefined} style={{ padding: 0, overflow: "visible" }}>
        {props.canManage || !courses.length || start?.kind === "all_finished" ? (
          <p className={cx("lead")} style={{ marginTop: 0 }}>{agentOn ? <span className={cx("aura")}><Icon name="spark" /></span> : null}
            {!props.loaded ? " " : props.canManage ? hostLead(courses.map((entry) => entry.course), learning)
              : start?.kind === "all_finished" ? "You've finished every course." : "Nothing to learn here yet."}
          </p>
        ) : null}
        {/* Someone who has finished everything has no Start here block to carry the line, and is told all the same. */}
        {props.loaded && start?.kind === "all_finished" ? <p className={cx("lab", "khost-sees")} style={{ marginTop: 0 }}>{HOST_SEES_PROGRESS}</p> : null}
        {/* One bar, for everyone: it asks the guide. Nothing is added through it. */}
        {agentOn ? (
          <button type="button" className={cx("ask kask kask-btn")} onClick={() => openGuideFromSearch()}>
            <Icon name="spark" extra="sp" /><span>Ask anything {props.communityName} knows</span>
          </button>
        ) : null}

        {/* On narrow screens with no right rail, keep the Community brain button reachable.
            Builders' notes & files ("What your guide knows") lives inside the Community brain page. */}
        {(() => {
          const showBrain = Boolean(
            props.onOpenBrain &&
            !wide &&
            (brainHasContent(brain) || liveCourses.some((entry) => entry.lessons.length > 0) || props.canManage),
          );
          if (!showBrain) return null;
          return (
            <div className={cx("kbtns")}><div className={cx("kbtns-row")}>
              <button type="button" className={cx("btn sm")} onClick={() => props.onOpenBrain?.()}>Community brain</button>
            </div></div>
          );
        })()}

        {!props.loaded && courses.length === 0 ? <CourseCatalogSkeleton /> : null}

        {here ? (
          <div className={cx("khero-wrap")}>
          <button type="button" className={cx("khero")} onClick={() => { props.onOpenCourse(here.course.id); if (here.nextLesson) chooseLesson(here.nextLesson.id); }}>
            <CourseCover course={here.course} extra="khero-cover" loading="eager" />
            <span className={cx("khero-body")}>
              <span className={cx("khero-eye")}>{here.done > 0 ? "Continue" : "Start here"}{courses.length > 1 ? ` · Course ${hereAt + 1} of ${courses.length}` : ""}</span>
              <b>{here.course.name}</b>
              {firstLine(here.course.description_md) ? <span className={cx("s")}>{firstLine(here.course.description_md)}</span> : null}
              {here.nextLesson ? (
                <span className={cx("khero-next")}>
                  <i>{here.lessons.indexOf(here.nextLesson) + 1}</i>
                  <span><b>{here.nextLesson.title}</b><em>{here.done > 0 ? "Your next lesson" : "The first lesson"}</em></span>
                </span>
              ) : null}
              <span className={cx("khero-prog")}><span className={cx("bar", "kbar")}><i style={{ width: `${here.total ? Math.round((here.done / here.total) * 100) : 0}%` }} /></span>{here.done} of {here.total} {here.total === 1 ? "lesson" : "lessons"} done</span>
              {/* Members only (a host never has this block); "View as a member" shows it too, since it is what members see. */}
              <span className={cx("lab", "khost-sees")}>{HOST_SEES_PROGRESS}</span>
              <span className={cx("acts")}><span className={cx("btn go", "lg")}><Icon name="play" />{here.done > 0 ? "Continue" : "Start"}</span></span>
            </span>
          </button>
          </div>
        ) : null}

        {/* One course: the block above is the whole shelf. */}
        {props.loaded && (props.canManage || courses.length > 1) ? (<>
        <div className={cx("khead")}>
          <span className={cx("lab")}>{props.canManage ? "Courses" : "All courses"}</span>
          {props.canManage ? null : <span className={cx("lab")} style={{ marginLeft: 10, fontWeight: 400 }}>In the order your host suggests. Open any of them.</span>}
          {props.canManage && props.onReorderCourses && courses.length > 1 ? <span className={cx("lab")} style={{ marginLeft: 10, fontWeight: 400 }}>Drag a course to change the order members see.</span> : null}
        </div>
        {newCourseError ? <p className={cx("sub")} role="alert" style={{ color: "var(--bad)", marginBottom: 10 }}>{newCourseError}</p> : null}
        <div ref={setShelfGridEl} className={cx("kgrid")}>
          {callsCard}
          {shelf.items.map(({ course, lessons }, position) => {
            const progress = courseProgress(lessons, done);
            const row = summaryBy.get(course.id);
            const canDrag = props.canManage && Boolean(props.onReorderCourses) && courses.length > 1;
            const at = courses.findIndex((entry) => entry.course.id === course.id);
            return (
              <div key={course.id} className={cx("kcard", courseDrag.held === course.id && "gap")} {...(canDrag ? courseDrag.item(course.id) : null)}>
              {/* Held by its grip (instant drag) or tap-and-hold on the card to drag around. */}
              {canDrag ? (
                <button type="button" className={cx("kgrip", "oncard")} aria-label={`Move ${course.name}. Drag, or use the arrow keys.`} title="Drag to reorder" disabled={movingCourse}
                  onKeyDown={(event) => { if (event.key === "ArrowLeft" || event.key === "ArrowUp") { event.preventDefault(); void moveCourse(at, -1); } else if (event.key === "ArrowRight" || event.key === "ArrowDown") { event.preventDefault(); void moveCourse(at, 1); } }}
                  {...courseDrag.grip(course.id)}><GripDots /></button>
              ) : null}
              {props.canManage && course.module_status === "draft" ? <span className={cx("kdraft")}>Draft</span> : null}
              <button type="button" className={cx("kcourse")} {...(canDrag ? courseDrag.hold(course.id) : null)} onClick={() => props.onOpenCourse(course.id)}>
                <CourseCover course={course} />
                <b><i className={cx("knum")}>{shelf.from + position}</i><span>{course.name}</span></b>
                {/* One line: where it stands on the left, how long it is on the right. */}
                <span className={cx("kmeta")}>
                  {props.canManage ? (
                    <span>{course.module_status === "draft" ? "Draft" : row ? `${row.started} started · ${row.finished} finished` : "Nobody has started"}</span>
                  ) : (<>
                    {progress.percent > 0 && progress.percent < 100 ? <span className={cx("bar", "kbar")}><i style={{ width: `${progress.percent}%` }} /></span> : null}
                    <span>{courseProgressWord(progress.percent)}</span>
                  </>)}
                  <span className={cx("right")}>{lessons.length} {lessons.length === 1 ? "lesson" : "lessons"}</span>
                </span>
              </button>
              </div>
            );
          })}
          {/* A new course is a card on the shelf: one click makes a draft and opens it. */}
          {props.onCreateCourse ? <button type="button" className={cx("kcourse knew")} disabled={creatingCourse} onClick={() => void newCourse()}><Icon name="plus" />{creatingCourse ? "Making it…" : "New course"}</button> : null}
        </div>
        {shelf.pages > 1 ? (
          <div className={cx("kpager")}>
            <span>{shelf.from}–{shelf.to} of {courses.length} courses</span>
            <div className={cx("kpager-acts")}>
              <button type="button" className={cx("btn sm kpager-btn")} disabled={shelf.page === 0} onClick={() => setShelfPage(shelf.page - 1)}><Icon name="back" />Previous</button>
              <button type="button" className={cx("btn sm kpager-btn")} disabled={shelf.page >= shelf.pages - 1} onClick={() => setShelfPage(shelf.page + 1)}>Next<Icon name="arrow" /></button>
            </div>
          </div>
        ) : null}
        </>) : null}
        {/* No shelf (one course for a member): Calls still has its card. */}
        {callsCard && !(props.loaded && (props.canManage || courses.length > 1)) ? (
          <>
            <div className={cx("khead")}><span className={cx("lab")}>Calls</span></div>
            <div className={cx("kgrid")}>{callsCard}</div>
          </>
        ) : null}
      </div>
    );
  }

  return <><KitApp view="know" host={props.canManage} part="flow">{page}</KitApp>{wide && rail ? props.renderRail(rail) : null}</>;
}
