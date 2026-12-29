import { useState } from "react";
import { UserAvatar } from "../../../../shared/UserAvatar";
import { StableFramedMedia } from "../../../../shared/StableFramedMedia";
import type { CommunityLandingPage, CommunityLandingPlan } from "../../../../shared/cloudCommunityLandingGateway";
import { Icon } from "../v1/kit";

type Courses = CommunityLandingPage["community"]["courses"];
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const lessons = (courses: Courses) => count(courses.reduce((sum, c) => sum + c.lessons, 0), "lesson");

export function publicAbout(page: CommunityLandingPage): string {
  const about = page.community.about?.trim() ?? "";
  if (page.gate !== "checkout" || page.plans.length) return about;
  // Omit a standalone stale membership price while checkout is paused.
  return about.split(/\r?\n/).filter(line =>
    !/^membership is\s+[$£€]\s*[\d.,]+\s*(?:a |per |\/)\s*(?:month|year)\.?$/i.test(line.trim())
  ).join("\n").trim();
}

export function MembershipHighlights({ page, plan }: { page: CommunityLandingPage; plan?: CommunityLandingPlan }) {
  const { courses } = page.community;
  // Never present a community-wide inventory as a paid tier's entitlements.
  const items = plan ? plan.includes : [
    courses.length ? `${count(courses.length, "course")} · ${lessons(courses)}` : null,
    page.events.length ? count(page.events.length, "upcoming event") : null,
    page.guide ? "On-demand AI guide" : null,
    page.app ? page.app.name + " app" : null,
  ];
  const highlights = items.filter(Boolean);
  if (!highlights.length) return null;
  return <ul className="offer-benefits">{highlights.map((item, i) => (
    <li key={i}><Icon name="check" />{item}</li>
  ))}</ul>;
}

function CourseArt({ index }: { index: number }) {
  const shape = index % 3;
  return (
    <span className="offer-art" aria-hidden="true">
      <svg viewBox="0 0 60 60" fill="none" stroke="currentColor">
        {Array.from({ length: 8 }, (_, j) => shape === 0
          ? <circle key={j} cx={21 + j * 2.4} cy="30" r="15" />
          : shape === 1
            ? <rect key={j} x="12" y="12" width="36" height="36" rx="4" transform={`rotate(${j * 7} 30 30)`} />
            : <ellipse key={j} cx="30" cy="30" rx="12" ry="22" transform={`rotate(${j * 23} 30 30)`} />)}
      </svg>
    </span>
  );
}

export function CourseCatalog({ courses }: { courses: Courses }) {
  if (!courses.length) return null;
  return (
    <section className="cl-section">
      <div className="offer-course-heading"><h2>Courses</h2><span>{lessons(courses)}</span></div>
      <div className="offer-courses">
        {courses.map((course, index) => (
          <details key={index}>
            <summary>
              {course.banner_url ? <StableFramedMedia className="offer-course-cover" imageUrl={course.banner_url}
                frame={{ focusX: course.banner_focus_x, focusY: course.banner_focus_y, zoom: course.banner_zoom }}
                alt="" loading="lazy" fallback={<CourseArt index={index} />} /> : <CourseArt index={index} />}
              <span>{course.title}<small>{count(course.lessons, "lesson")}</small></span>
              <Icon name="plus" />
            </summary>
            <p>{course.summary || "Lesson content is available to members."}</p>
          </details>
        ))}
      </div>
    </section>
  );
}

export function MobileOfferFacts({ page, label }: { page: CommunityLandingPage; label: string }) {
  const c = page.community;
  return <div className="offer-mobile-facts">
    <span><Icon name="check" />{label}</span>
    {c.member_count > 1 && <span><Icon name="users" />{c.member_count.toLocaleString()} members</span>}
    {c.courses.length > 0 ? <span><Icon name="book" />{count(c.courses.length, "course")}</span>
      : page.app ? <span><Icon name="arrow" />App access</span> : null}
    {page.host && <span><UserAvatar className="cl-face" name={page.host.name} imageUrl={page.host.avatar_url}
      focusX={page.host.avatar_focus_x} focusY={page.host.avatar_focus_y} zoom={page.host.avatar_zoom} alt="" aria-hidden />By {page.host.name}</span>}
  </div>;
}

export function OfferQuestions({ page }: { page: CommunityLandingPage }) {
  const [index, setIndex] = useState(0);
  const courses = page.community.courses.filter(course => course.summary).slice(0, 3);
  const current = courses[index] ?? courses[0];
  const free = page.gate === "join";
  return <>
    {page.guide && current && <section className="cl-section offer-guide">
      <div className="offer-course-heading"><h2>Ask the Guide</h2><span>Course previews</span></div>
      <div className="offer-prompts">{courses.map((c, i) =>
        <button key={i} type="button" aria-pressed={current === c} onClick={() => setIndex(i)}>{c.title}</button>)}</div>
      <div className="offer-answer" aria-live="polite">{current.summary}<small>From {current.title}</small></div>
    </section>}
    <div className="offer-faq">
      {free && <details><summary>Do I need a payment card?</summary><p>No. You can join {page.community.name} for free.</p></details>}
      {page.gate === "request_access" && <details><summary>How do I get access?</summary><p>Sign in to request access. The host reviews your request before you can enter.</p></details>}
      {page.gate === "checkout" && <details><summary>How do I get access?</summary><p>{page.plans.length
        ? "Pay with Stripe, then sign in with the same email. Your membership starts once payment is confirmed."
        : "New memberships are paused. Existing members can still sign in."}</p></details>}
      <details><summary>What happens after I join?</summary><p>{page.app ? "Open " + page.app.name + " with the same verified email you use for Polynet." :
        "You can open the community in Polynet and explore the channels and resources included in your membership."}</p></details>
    </div>
  </>;
}
