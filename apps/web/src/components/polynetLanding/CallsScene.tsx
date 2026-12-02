import { useEffect, useRef, useState } from "react";
import { captureProductAnalyticsEvent } from "../../posthogAnalytics";
import { PREVIEW_COMMUNITY, colour, initials } from "./RealAppPreview";

// The calls section's scene (Neil, Dec 2: mocked on the design canvas, page
// "Website — Calls section"). Behind, last Friday's build call in the Polynet
// Room: the guide's lit tile and four people. In front, the same call as it
// lands in Knowledge → Calls: a slim replay bar with marks where the chat
// happened, then Recap / Transcript / Chat. As it comes into view it plays
// once: the call, it ends (the room dims, the guide's light brightens while
// it writes), and the recap stays. With less motion asked for, it rests on
// the last frame. The people are the preview's own (made up).

type Stage = "live" | "writing" | "done";
type Tab = "recap" | "transcript" | "chat";

const TOTAL_SECONDS = 41 * 60 + 12;
const PEOPLE = [
  { id: "u0", name: "Alex", label: "Alex (host)" },
  { id: "u1", name: "Maya", label: "Maya" },
  { id: "u2", name: "Dev", label: "Dev" },
  { id: "u3", name: "Priya", label: "Priya" },
];
const CHAT = [
  { at: 370, who: "Maya", text: "Here are my three welcome messages" },
  { at: 882, who: "Dev", text: "Stealing the second one" },
  { at: 1325, who: "Priya", text: "Do you send them all on day one?" },
];
const TRANSCRIPT: Array<[string, string]> = [
  ["Alex", "What do you send someone on their first day?"],
  ["Maya", "Three short messages: hello, one question, one place to post."],
  ["Dev", "I send one long one. Almost nobody answers it."],
];

function clock(seconds: number): string {
  const s = Math.max(0, Math.min(TOTAL_SECONDS, Math.round(seconds)));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function lessMotion(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

function track(action: string) {
  captureProductAnalyticsEvent("calls_scene_used", { action });
}

// The Polynet mark, its exact geometry, lit violet.
function Mark(props: { size: number }) {
  return (
    <svg width={props.size} height={props.size} viewBox="12 -2 488 488" aria-hidden="true">
      <g transform="translate(256 242) scale(1.0157) translate(-259 -238)">
        <g fill="none" stroke="#B9A2FF" strokeWidth="26" strokeLinecap="round">
          <line x1="133" y1="148" x2="258" y2="205" />
          <line x1="133" y1="148" x2="72" y2="295" />
          <line x1="72" y1="295" x2="258" y2="205" />
          <line x1="258" y1="205" x2="382" y2="98" />
          <line x1="382" y1="98" x2="440" y2="268" />
          <line x1="258" y1="205" x2="440" y2="268" />
          <line x1="258" y1="205" x2="304" y2="378" />
          <line x1="304" y1="378" x2="440" y2="268" />
        </g>
        <g fill="#B9A2FF">
          <circle cx="133" cy="148" r="34" />
          <circle cx="258" cy="205" r="62" />
          <circle cx="382" cy="98" r="34" />
          <circle cx="440" cy="268" r="40" />
          <circle cx="304" cy="378" r="34" />
          <circle cx="72" cy="295" r="34" />
        </g>
      </g>
    </svg>
  );
}

export function CallsScene() {
  const root = useRef<HTMLDivElement | null>(null);
  const [stage, setStage] = useState<Stage>(() => (lessMotion() ? "done" : "live"));
  const [tab, setTab] = useState<Tab>("recap");
  const [at, setAt] = useState(0);
  const [playing, setPlaying] = useState(false);

  // Plays once as it comes into view: the call, it ends, the recap stays.
  useEffect(() => {
    const node = root.current;
    if (lessMotion()) return;
    if (!node || typeof IntersectionObserver === "undefined") {
      setStage("done");
      return;
    }
    const timers: number[] = [];
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seen.disconnect();
      timers.push(window.setTimeout(() => setStage("writing"), 1400));
      timers.push(window.setTimeout(() => setStage("done"), 3600));
    }, { threshold: 0.45 });
    seen.observe(node);
    return () => {
      seen.disconnect();
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, []);

  // The replay bar plays as a quick preview (a minute of call a second).
  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      setAt((now) => {
        if (now >= TOTAL_SECONDS) {
          setPlaying(false);
          return TOTAL_SECONDS;
        }
        return now + 6;
      });
    }, 100);
    return () => window.clearInterval(timer);
  }, [playing]);

  const live = stage === "live";
  const writing = stage === "writing";
  const pct = (seconds: number) => `${(Math.min(TOTAL_SECONDS, seconds) / TOTAL_SECONDS) * 100}%`;
  const pick = (next: Tab) => {
    setTab(next);
    track(`tab_${next}`);
  };
  const jump = (seconds: number) => {
    setAt(seconds);
    setPlaying(false);
    track("chat_jump");
  };

  return (
    <div className={`gsc clsc ${stage}`} ref={root}>
      {/* Behind: the room, mid-call. */}
      <div className="gsc-back" aria-hidden="true">
        <div className="clsc-room">
          <span className="clsc-rec">
            <i />
            {live ? `Recording · ${PREVIEW_COMMUNITY} is listening` : "Call ended · 41 min"}
          </span>
          <div className="clsc-tiles">
            <div className="clsc-tile guide">
              <span className="clsc-light" />
              <Mark size={48} />
              <span className="clsc-name">
                <b>{PREVIEW_COMMUNITY}</b>
                {live ? <em>Listening</em> : writing ? <em>Writing the recap</em> : null}
              </span>
            </div>
            {PEOPLE.map((person, index) => (
              <div key={person.id} className={`clsc-tile${index === 0 && live ? " speaking" : ""}`}>
                <span className="clsc-face" style={{ background: colour(person.id) }}>{initials(person.name)}</span>
                <span className="clsc-name">{person.label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* In front: the same call, as it lands in Knowledge → Calls. */}
      <article className="clsc-card">
        <span className="clsc-where">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="6" width="13" height="12" rx="2.5" />
            <path d="M16 10.5 21 7.5v9l-5-3" />
          </svg>
          Knowledge · {PREVIEW_COMMUNITY} calls
        </span>
        <div className="clsc-head">
          <span>Last Friday · 41 min · 4 people</span>
          <b>Friday build call</b>
        </div>

        <div className="clsc-replay">
          <button
            type="button"
            className="clsc-play"
            aria-label={playing ? "Pause the replay" : "Play the replay"}
            onClick={() => {
              setPlaying((now) => !now);
              if (at >= TOTAL_SECONDS) setAt(0);
              track("play");
            }}
          >
            {playing ? (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" /></svg>
            )}
          </button>
          <div className="clsc-track" aria-hidden="true">
            <span className="clsc-rail" />
            <span className="clsc-done" style={{ width: pct(at) }} />
            {CHAT.map((line) => <span key={line.at} className="clsc-mark" style={{ left: pct(line.at) }} />)}
            <span className="clsc-head-dot" style={{ left: pct(at) }} />
          </div>
          <span className="clsc-time">{clock(at)} / {clock(TOTAL_SECONDS)}</span>
        </div>

        <div className="clsc-tabs" role="tablist" aria-label="What was said">
          {(["recap", "transcript", "chat"] as Tab[]).map((id) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "on" : undefined} onClick={() => pick(id)}>
              {id === "recap" ? "Recap" : id === "transcript" ? "Transcript" : `Chat · ${CHAT.length}`}
            </button>
          ))}
        </div>

        <div className="clsc-panel" role="tabpanel">
          {tab === "recap" ? (
            live ? (
              <p className="clsc-quiet">The recap appears here when the call ends.</p>
            ) : (
              <>
                <p>The group went through how to welcome a new member in their first week. Maya's three-message welcome got the most replies.</p>
                {stage === "done" ? (
                  <div className="clsc-decided">
                    <span>Decided</span>
                    <p>Everyone writes their own welcome before the next call.</p>
                  </div>
                ) : null}
                <span className={`clsc-by${writing ? " writing" : ""}`}>
                  <i />
                  {writing ? `${PREVIEW_COMMUNITY} is writing the recap…` : `Written by ${PREVIEW_COMMUNITY} from the call and its chat`}
                </span>
              </>
            )
          ) : tab === "transcript" ? (
            <div className="clsc-lines">
              {TRANSCRIPT.map(([who, text]) => <p key={text}><b>{who}</b> {text}</p>)}
            </div>
          ) : (
            <div className="clsc-lines">
              {CHAT.map((line) => (
                <p key={line.at} className="clsc-chat">
                  <button type="button" aria-label={`Play from ${clock(line.at)}`} onClick={() => jump(line.at)}>{clock(line.at)}</button>
                  <span><b>{line.who}</b> {line.text}</span>
                </p>
              ))}
              <span className="clsc-quiet">Pick a time to jump the replay there.</span>
            </div>
          )}
        </div>
      </article>
    </div>
  );
}
