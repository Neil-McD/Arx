// Design system v1: the command palette ("Search or ask", ⌘K), from the mock.
// A typed query can also open Knowledge directly, including without a Guide.
import { entityPath } from "./entityChips";
import { communityResourceIsMemberVisiblePage } from "./communityResourceVisibility";

export type PaletteIcon = "home" | "inbox" | "hash" | "lock" | "stars" | "cal" | "users" | "sliders" | "spark";

export type PalettePlace = {
  id: string;
  label: string;
  icon: PaletteIcon;
  // "3 new", "mentioned": shown on the right of the row.
  hint?: string | null;
  // Places with something new rise to the top of the empty palette.
  fresh?: boolean;
  // Channels only show in the empty palette when something is new in them.
  quiet?: boolean;
};

export type PaletteCommunity = { id: string; label: string; initials: string; fresh?: boolean };

export type KnowledgeItem = {
  kind: "knowledge"; id: string; label: string; path: string;
  icon: "book" | "file"; hint: string; snippet?: string;
};

export type PaletteItem =
  | KnowledgeItem
  | { kind: "place"; id: string; label: string; icon: PaletteIcon; hint: string | null }
  | { kind: "ask"; id: string; label: string; question: string }
  | { kind: "community"; id: string; label: string; initials: string; hint: string | null };

export type PaletteSection = { key: "go" | "ask" | "community" | "knowledge"; label: string; items: PaletteItem[] };

const MAX_KNOWLEDGE = 6;
const MAX_PLACES = 6;
const MAX_COMMUNITIES = 4;

function normalize(text: string): string {
  return text.trim().toLowerCase().replace(/^#/, "").replace(/\s+/g, " ");
}

// 3: the label starts with the query, 2: a word in it does, 1: it contains it.
export function matchScore(label: string, query: string): number {
  const q = normalize(query);
  if (!q) return 0;
  const text = normalize(label);
  if (text.startsWith(q)) return 3;
  if (text.split(/[\s\-_/·]+/).some((word) => word.startsWith(q))) return 2;
  return text.includes(q) ? 1 : 0;
}

function placeItem(place: PalettePlace): PaletteItem {
  return { kind: "place", id: place.id, label: place.label, icon: place.icon, hint: place.hint ?? null };
}

function communityItem(community: PaletteCommunity): PaletteItem {
  return { kind: "community", id: community.id, label: community.label, initials: community.initials, hint: community.fresh ? "new" : null };
}

function ranked<T extends { label: string }>(entries: T[], query: string): T[] {
  return entries
    .map((entry, index) => ({ entry, index, score: matchScore(entry.label, query) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((row) => row.entry);
}

export function paletteSections(args: {
  query: string;
  places: PalettePlace[];
  knowledge?: readonly KnowledgeEntry[];
  suggestions: string[];
  communities: PaletteCommunity[];
  // A community without its agent: navigation and Knowledge only, no asking.
  ask?: boolean;
}): PaletteSection[] {
  const canAsk = args.ask !== false;
  const query = args.query.trim();
  const sections: PaletteSection[] = [];
  if (!query) {
    // Fresh places first, then the rest in their own order; quiet channels wait to be typed for.
    const shown = args.places.filter((place) => !place.quiet || place.fresh);
    const ordered = [...shown.filter((place) => place.fresh), ...shown.filter((place) => !place.fresh)];
    const go = ordered.slice(0, MAX_PLACES).map(placeItem);
    if (go.length) sections.push({ key: "go", label: "Go to", items: go });
    const ask = (canAsk ? args.suggestions : []).slice(0, 2).map((question, index) => ({ kind: "ask" as const, id: `ask:${index}`, label: question, question }));
    if (ask.length) sections.push({ key: "ask", label: "Ask your guide", items: ask });
    const communities = args.communities.slice(0, MAX_COMMUNITIES).map(communityItem);
    if (communities.length) sections.push({ key: "community", label: "Switch community", items: communities });
    return sections;
  }
  const go = ranked(args.places, query).slice(0, MAX_PLACES).map(placeItem);
  if (go.length) sections.push({ key: "go", label: "Go to", items: go });
  const matches = searchKnowledge(args.knowledge ?? [], query);
  if (matches.length) {
    const section: PaletteSection = { key: "knowledge", label: "Knowledge", items: matches };
    // Keep an exact navigation shortcut first.
    if (go.length && normalize(go[0].label) === normalize(query)) sections.push(section);
    else sections.unshift(section);
  }
  const communities = ranked(args.communities, query).slice(0, MAX_COMMUNITIES).map(communityItem);
  if (communities.length) sections.push({ key: "community", label: "Switch community", items: communities });
  if (canAsk) sections.push({ key: "ask", label: "Ask your guide", items: [{ kind: "ask", id: "ask:typed", label: query, question: query }] });
  return sections;
}

export function paletteItems(sections: PaletteSection[]): PaletteItem[] {
  return sections.flatMap((section) => section.items);
}

type CourseRow = {
  id: string; community_id?: string | null; module_status: "draft" | "live";
  is_virtual?: boolean; name: string; description_md: string | null;
};
type LessonRow = {
  id: string; community_id?: string | null; module_id: string | null;
  title: string; resource_role: "page" | "source"; body_md: string | null;
  body_chars?: number | null; url?: string | null; file_key?: string | null;
};
export type KnowledgeEntry = { item: KnowledgeItem; title: string; body: string; lower: string };

// Index once per Knowledge update. Keep duplicate lesson names separate by ID.
export function knowledgeEntries(
  communityId: string, slug: string, canManage: boolean,
  modules: readonly CourseRow[], resources: readonly LessonRow[],
): KnowledgeEntry[] {
  if (!communityId || !slug) return [];
  const entries: KnowledgeEntry[] = [];
  const courses = new Map<string, CourseRow>();
  const live = new Set<string>();
  function add(item: KnowledgeItem, markdown: string | null) {
    const body = (markdown ?? "").replace(/!?\[([^\[\]]*)\]\([^()]*\)/g, "$1")
      .replace(/[*`~]/g, "").replace(/\s+/g, " ").trim();
    entries.push({ item, title: normalize(item.label), body, lower: body.toLowerCase() });
  }
  for (const course of modules) {
    if (course.community_id !== communityId || course.is_virtual || !course.name.trim()) continue;
    if (course.module_status === "live") live.add(course.id);
    else if (!canManage) continue;
    const path = entityPath(slug, { kind: "course", id: course.id, name: course.name });
    if (!path) continue;
    courses.set(course.id, course);
    add({ kind: "knowledge", id: "course:" + course.id, label: course.name, path, icon: "book",
      hint: live.has(course.id) ? "Course" : "Draft course" }, course.description_md);
  }
  for (const row of resources) {
    if (row.community_id !== communityId || row.resource_role !== "page" || !row.title.trim()) continue;
    const course = courses.get(row.module_id ?? "");
    if (!course) continue;
    if (!canManage && !communityResourceIsMemberVisiblePage({
      moduleId: course.id, role: row.resource_role, title: row.title, bodyMd: row.body_md,
      bodyChars: row.body_chars, url: row.url, fileKey: row.file_key,
    }, live)) continue;
    const path = entityPath(slug, { kind: "lesson", id: row.id, name: row.title, parentId: course.id });
    if (path) add({ kind: "knowledge", id: "lesson:" + row.id, label: row.title, path, icon: "file",
      hint: (live.has(course.id) ? "Lesson · " : "Draft lesson · ") + course.name }, row.body_md);
  }
  return entries;
}

function searchKnowledge(entries: readonly KnowledgeEntry[], query: string): KnowledgeItem[] {
  const q = normalize(query);
  if (!q || query.startsWith("#")) return [];
  const matches: { score: number; item: KnowledgeItem }[] = [];
  for (const { item, title, body, lower } of entries) {
    const score = title === q ? 4 : matchScore(title, q);
    if (score) matches.push({ score, item });
    else if (q.length >= 2) {
      const at = lower.indexOf(q);
      if (at < 0) continue;
      const start = Math.max(0, at - 12);
      const end = start + 120;
      const snippet = (start ? "…" : "") + body.slice(start, end).trim() + (end < body.length ? "…" : "");
      matches.push({ score: 0, item: { ...item, snippet } });
    }
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, MAX_KNOWLEDGE).map(({ item }) => item);
}
