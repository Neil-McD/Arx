import { useEffect, useRef, useState } from "react";
import { captureProductAnalyticsEvent } from "../../posthogAnalytics";
import { GuideSuggests } from "../../v1/KitGuideSuggests";
import { Eyebrow, KitApp, Talk, Theirs } from "../../v1/kit";
import { CHECK_IN, PREVIEW_COMMUNITY } from "./RealAppPreview";

// A separate follow-up after the weekly workshop, using the same private
// check-in controls as Home. This demo never contacts a community member.
type Draft = "waiting" | "sent" | "skipped";

function track(action: string) {
  captureProductAnalyticsEvent("chief_scene_used", { action });
}

export function morningBrief(waiting: number): string {
  const lead =
    "Good morning. Friday’s workshop recap is ready. Maya missed the session on launching a paid membership.";
  return `${lead} ${waiting === 2 ? "Two things need you." : waiting === 1 ? "One thing needs you." : "That's everything for today."}`;
}

export function ChiefScene() {
  const [checkIn, setCheckIn] = useState<Draft>("waiting");
  const [said, setSaid] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const root = useRef<HTMLDivElement | null>(null);

  // As it comes into view, Maya’s check-in opens by itself, so the exact words show.
  useEffect(() => {
    const node = root.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const seen = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        seen.disconnect();
        setOpen("coach:c1");
      },
      { threshold: 0.45 },
    );
    seen.observe(node);
    return () => seen.disconnect();
  }, []);

  const waiting = checkIn === "waiting" ? 1 : 0;
  return (
    <div className="gsc csc" ref={root}>
      <div className="gsc-front">
        <KitApp view="home" host part="main">
          <div className="gsc-chat csc-chat">
            <Eyebrow community={PREVIEW_COMMUNITY} time="8:00 am" />
            <div className="csc-brief">
              <Talk>
                <Theirs>
                  <p>{morningBrief(waiting)}</p>
                </Theirs>
              </Talk>
            </div>
            <GuideSuggests
              label="Needs you"
              drafts={[]}
              onPost={async () => null}
              onSkip={() => undefined}
              coachDrafts={
                checkIn === "waiting"
                  ? [
                      {
                        ...CHECK_IN,
                        member_name: "Maya Chen",
                        member_handle: "maya-chen",
                        signal_summary: "Missed the last two workshops. Her launch is next week.",
                        text: "Hey Maya, Friday’s recap is in Knowledge. The checklist at the end covers how to open your first five spots. Want me to look over your join page before launch?",
                      },
                    ]
                  : []
              }
              onSendCoach={async () => {
                track("check_in_sent");
                setCheckIn("sent");
                setSaid("Sent to Maya’s private Guide chat.");
                return null;
              }}
              onSkipCoach={() => {
                track("check_in_skipped");
                setCheckIn("skipped");
                setSaid("Skipped. Nothing was sent to Maya.");
              }}
              openRow={open}
            />
            {said ? (
              <p className="csc-said" role="status">
                {said}
              </p>
            ) : null}
            <div className="csc-allowance" aria-label="AI credits this month: 6,400 of 20,000">
              <span>AI credits this month</span>
              <i>
                <b style={{ width: "32%" }} />
              </i>
              <span>6,400 / 20,000</span>
            </div>
          </div>
        </KitApp>
      </div>
    </div>
  );
}
