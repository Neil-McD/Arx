import { useState } from "react";
import { ArrowUpRight, ChevronDown, RotateCcw, Library } from "lucide-react";
import { Btn, cx, KitApp } from "../../v1/kit";
import { MARKS } from "./HarnessStack";

const lessons = [
  [
    "Welcome to the club",
    "Introduce yourself in #general. Tell us who you want to help and what they’ll be able to do after a month with you.",
  ],
  [
    "Picking your first offer",
    "Start with a question you’ve already answered three times. Turn that answer into one result you can help someone achieve.",
  ],
  [
    "Pricing your first offer",
    "Choose a monthly price. If you offer a founding rate, decide how many people can claim it and how long they’ll keep it.",
  ],
  [
    "Your first ten customers",
    "Write a personal invitation to ten people who’ve asked you for help. Share the first reply in #wins.",
  ],
];
const course = "Start here";
function Course() {
  const [published, setPublished] = useState(false);
  const [lesson, setLesson] = useState<number | null>(null);
  return (
    <div className="approval">
      <div className="rpw gsc-win">
        <div className="rpw-panel">
          <div className="rpw-head">
            <span className="rpw-ch">
              <Library size={15} aria-hidden="true" /> Knowledge
            </span>
            <span className="msc-mode">The Build Club</span>
          </div>
          <div className="rpw-body">
            <div className="rpw-page gsc-page">
              <KitApp view="know" part="flow" host>
                <p className={cx("lab")}>Course · 4 lessons</p>
                <div className="course-head">
                  <h3 className="gsc-h">{course}</h3>
                  <span className={published ? "published" : ""}>{published ? "Published" : "Draft"}</span>
                </div>
                <div className={cx("klrows")}>
                  {lessons.map(([title, body], i) => (
                    <div key={title}>
                      <button
                        type="button"
                        className={cx("kl", lesson === i && "on")}
                        aria-expanded={lesson === i}
                        onClick={() => setLesson(lesson === i ? null : i)}
                      >
                        <span className={cx("kdot")} />
                        <span className={cx("kl-t")}>{title}</span>
                        <ChevronDown size={14} />
                      </button>
                      {lesson === i && <p className="draft-body">{body}</p>}
                    </div>
                  ))}
                </div>
                <div className={cx("gask")}>
                  {published ? (
                    <div className={cx("gdid")} role="status">
                      <span>Published. Members can open all four lessons.</span>
                    </div>
                  ) : (
                    <section className={cx("gbox")} aria-label="Tell Claude to publish the course">
                      <h3>Happy with the draft? Tell Claude.</h3>
                      <div className={cx("gacts")}>
                        <Btn small go onClick={() => setPublished(true)}>
                          “Publish it”
                        </Btn>
                      </div>
                    </section>
                  )}
                </div>
              </KitApp>
            </div>
          </div>
        </div>
      </div>
      <div className="sample-foot">
        <span>Sample course · Founder view</span>
        {published && (
          <button
            type="button"
            className="text-link"
            onClick={() => {
              setPublished(false);
              setLesson(null);
            }}
          >
            <RotateCcw size={13} />
            Try again
          </button>
        )}
      </div>
    </div>
  );
}

export function YourAI() {
  const claude = MARKS.find((x) => x.id === "claude")!;
  return (
    <section className="chapter personal" id="agent" aria-labelledby="agent-title">
      <div className="words">
        <h2 id="agent-title">Bring the AI you already use.</h2>
        <p>
          Use Claude to turn a conversation into a course. Members can study the lessons with their own AI. Polynet
          checks your permissions with every request.
        </p>
        <div className="prompt-example">
          <span>
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
              <path d={claude.d} fill={claude.color} />
            </svg>{" "}
            You, in Claude
          </span>
          <blockquote>“Turn our welcome posts into a short course for new members.”</blockquote>
        </div>
        <p className="prompt-result">Claude drafts four lessons. They go live when you tell it to publish.</p>
        <a className="text-link" href="/ai">
          Connect your AI <ArrowUpRight size={16} />
        </a>
      </div>
      <Course />
    </section>
  );
}
