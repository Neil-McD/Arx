import { useMemo, useState } from "react";
import { BRAIN_MAP_MIN_NODES, type BrainMap } from "../../../../shared/communityBrain";
import type { CommunityLandingPage } from "../../../../shared/cloudCommunityLandingGateway";
import { KitBrainMap } from "../v1/KitBrainMap";
import { OfferDialog } from "./CommunityOfferMedia";

type Community = CommunityLandingPage["community"];

// No member query. The public catalog supplies counts, never lesson bodies or private graph edges.
function publicMap(c: Community): BrainMap | null {
  const lessons = c.courses.reduce((n, course) => n + course.lessons, 0);
  // Bound the layout cost. Large catalogs still have the normal course list.
  if (lessons < BRAIN_MAP_MIN_NODES || lessons > 200) return null;
  return {
    center: { name: c.name, kind: "community" },
    counts: { courses: c.courses.length, lessons, learned: 0, this_week: 0 },
    can_manage: false, subjects: [], points: [], pods: [], arcs: [], hidden: {},
    courses: c.courses.map((course, i) => ({
      id: "course:" + i, name: course.title.length > 22 ? course.title.slice(0, 20) + "…" : course.title, order: i,
      lessons: Array.from({ length: course.lessons }, (_, j) => ({
        id: "lesson:" + i + ":" + j, title: "Lesson " + (j + 1), order: j + 1, done: false, use: 0,
      })),
    })),
  };
}

export function CommunityOfferMap({ page }: { page: CommunityLandingPage }) {
  const [open, setOpen] = useState(false);
  const [selected, select] = useState<string | null>(null);
  const map = useMemo(() => publicMap(page.community), [page.community]);
  if (!map) return null;
  const course = selected ? page.community.courses[Number(selected.split(":")[1])] : null;
  return <div className="offer-map">
    <button type="button" className="offer-map-open" onClick={() => setOpen(true)} aria-label="Expand course map">
      <KitBrainMap map={map} size="panel" now={0} />
      <span>{page.guide ? "Community brain" : "Course map"}<small>{map.counts.lessons} lessons</small></span>
      <svg className="offer-expand" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><path d="M14 4h6v6m0-6-7 7M4 14v6h6m-6 0 7-7"/></svg>
    </button>
    {open && <OfferDialog title={page.community.name + " · Course map"} close={() => setOpen(false)}>
      <div className="offer-map-full"><KitBrainMap map={map} size="page" now={0} selectedId={selected} onSelect={select} onClear={() => select(null)} /></div>
      <p aria-live="polite">{course ? <><strong>{course.title}</strong> · {course.lessons} {course.lessons === 1 ? "lesson" : "lessons"}<br/>{course.summary}</> : "Select a course or lesson to see the course overview."}</p>
    </OfferDialog>}
  </div>;
}
