import { useEffect, useState, useRef } from "react";
import { FigureLearns, FigureActs, FigureDecides } from "./LandingFigures";
import { GuideScene } from "./GuideScene";
import { BrainScene } from "./BrainScene";
import { YourAI } from "./agent";
import { ChiefScene } from "./ChiefScene";
import { BoardScene } from "./BoardScene";
import { Memberships } from "./money";
import { ArrowRight, Maximize2, Network, RotateCcw, Sparkles, X } from "lucide-react";

const rows: [React.ComponentType, string, string][] = [
  [
    FigureLearns,
    "It learns.",
    "The Guide turns Priya and Jon’s pricing advice into a note with links to both posts.",
  ],
  [
    FigureActs,
    "It answers.",
    "Dev asks what to charge. His private Guide finds their advice and the right lesson.",
  ],
  [FigureDecides, "You decide.", "Check the sources, correct the advice or remove it from memory."],
];

function Shift() {
  const group = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!matchMedia("(hover: none) and (prefers-reduced-motion: no-preference)").matches) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const item of entries)
          if (item.isIntersecting) {
            item.target.classList.add("play");
            observer.unobserve(item.target);
          }
      },
      { threshold: 0.55 },
    );
    group.current?.querySelectorAll("article").forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, []);
  return (
    <section className="shift" aria-labelledby="shift-title">
      <div className="shift-intro">
        <h2 id="shift-title">
          Turn conversations
          <br />
          into collective knowledge.
        </h2>
        <p>
          A good answer in chat can help the next hundred members. Your Community Brain keeps it with the lesson it
          belongs to.
        </p>
      </div>
      <div className="figs" ref={group}>
        {rows.map(([Figure, title, description], i) => (
          <article key={title} className={"f" + (i + 1)}>
            <Figure />
            <div>
              <h3>{title}</h3>
              <p>{description}</p>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

function MemberProgress() {
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        type="button"
        className="text-link board-open"
        id="members-board"
        onClick={() => dialog.current?.showModal()}
      >
        See Dev’s first sale on the members board <Maximize2 size={14} />
      </button>
      <dialog
        className="board-view"
        ref={dialog}
        aria-labelledby="board-title"
        onClick={(e) => {
          if (e.target === dialog.current) dialog.current?.close();
        }}
      >
        <div>
          <header>
            <h3 id="board-title">Dev made his first $49 sale.</h3>
            <button type="button" aria-label="Close members board" onClick={() => dialog.current?.close()}>
              <X size={19} />
            </button>
          </header>
          <p>Both checkpoints are complete. Use the green arrow to move Dev to Active.</p>
          <BoardScene />
        </div>
      </dialog>
    </>
  );
}

function Memory() {
  const [pricing, update] = useState<string | null | undefined>(undefined);
  const [sample, reset] = useState(0);
  const [turn, ask] = useState(0);
  const [map, showMap] = useState(false);
  function toggleMap(e: React.MouseEvent) {
    if (map) ask((n) => n + 1);
    else if (e.detail === 0)
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>("#community-map .bsc-core")?.focus({ preventScroll: true }),
      );
    showMap(!map);
  }
  function onPricing(next?: string | null) {
    update(next);
    ask((n) => n + 1);
    showMap(false);
  }
  return (
    <section className="feat chapter" id="brain" aria-labelledby="brain-title">
      <div className="words">
        <h2 id="brain-title">
          Choose what your
          <br />
          community remembers.
        </h2>
        <p>Try correcting the pricing note or removing it. You’ll see the answer change in Dev’s private Guide.</p>
      </div>
      <div className={"memory" + (map ? " mapping" : "")} id="guide">
        <BrainScene key={sample} map={map} start={{ picked: "founding" }} onPricing={onPricing} />
        <div className="member-side">
          {!map && (
            <button
              type="button"
              className="map-hit"
              tabIndex={-1}
              aria-label="Open community map"
              onClick={() => showMap(true)}
            />
          )}
          <div className="note-actions">
            <button
              className="text-link map-toggle"
              type="button"
              onClick={toggleMap}
              aria-expanded={map}
              aria-controls="community-map"
            >
              {map ? (
                <>
                  <Sparkles size={15} />
                  Dev’s answer
                </>
              ) : (
                <>
                  <Network size={15} />
                  Explore the map
                </>
              )}
            </button>
            <button
              type="button"
              className="text-link"
              onClick={() => {
                onPricing(undefined);
                reset((n) => n + 1);
              }}
            >
              <RotateCcw size={14} />
              Reset demo
            </button>
          </div>
          <div hidden={map} className="answer" aria-live="polite">
            <GuideScene key={turn} pricing={pricing} />
          </div>
        </div>
      </div>
      <MemberProgress />
    </section>
  );
}
export function Story({ feeBps }: { feeBps: number }) {
  return (
    <div className="story43">
      <Shift />
      <Memory />
      <Memberships feeBps={feeBps} />
      <div className="tease47">
        <h2>
          Make your community part of <em>your product.</em>
        </h2>
        <div>
          <p>Give customers community access, give members product access, or sell both together.</p>
          <a href="/developers#access">
            Explore shared access <ArrowRight size={16} />
          </a>
        </div>
      </div>
      <YourAI />
      <Brief />
      <div className="links45" id="build">
        <a href="/ownership">
          Ownership &amp; security <ArrowRight size={17} />
          <small>See where data lives and what your AI can access.</small>
        </a>
        <a href="/developers">
          Developers <ArrowRight size={17} />
          <small>Build a programmable community with your checkout, API and AI.</small>
        </a>
      </div>
    </div>
  );
}

function Brief() {
  const [turn, reset] = useState(0);
  return (
    <section className="chapter brief45" id="chief-of-staff">
      <div className="words">
        <span>Chief of Staff · 8am brief</span>
        <h2>Who needs you this morning?</h2>
        <p>
          Maya missed Friday’s workshop. Your Chief of Staff spots the gap and drafts a check-in with the part of
          the recap she needs. Edit it, send it or skip it.
        </p>
        <button type="button" className="text-link" onClick={() => reset(turn + 1)}>
          <RotateCcw size={14} /> Reset demo
        </button>
      </div>
      <ChiefScene key={turn} />
    </section>
  );
}
