// Design system v1 — per-community Day-0 Welcome & Orientation card
// (docs/specs/community-onboarding-v1.md, Slice 1).
//
// Reused identically on Member Home and in Founder Settings preview so what
// founders preview is pixel-identical to what new members see.
import { useState } from "react";
import { ArrowRight, BookOpen, CalendarDays, ExternalLink, MessageSquare, Sparkles } from "lucide-react";
import { UserAvatar } from "../../../../shared/UserAvatar";
import { formatMomentWhen } from "../../../../shared/communityHomeMoments";
import type {
  CommunityOnboardingArrival,
  OnboardingStartingPoint,
} from "../../../../shared/communityOnboarding";
import { cx } from "./kit";
import "./KitOnboardingWelcome.css";

function StartingPointIcon({ kind }: { kind: OnboardingStartingPoint["kind"] }) {
  if (kind === "course") return <BookOpen size={15} strokeWidth={1.7} aria-hidden="true" />;
  if (kind === "event") return <CalendarDays size={15} strokeWidth={1.7} aria-hidden="true" />;
  if (kind === "app") return <ExternalLink size={15} strokeWidth={1.7} aria-hidden="true" />;
  return <MessageSquare size={15} strokeWidth={1.7} aria-hidden="true" />;
}

export function KitOnboardingWelcome(props: {
  arrival: CommunityOnboardingArrival;
  onOpenChannelByName?: (channelName: string) => void;
  onOpenKnowledge?: () => void;
  onOpenEvents?: () => void;
  onAskPrompt?: (prompt: string) => void;
  onDismiss?: () => void;
  dismissLabel?: string;
}) {
  const { arrival } = props;
  const [previewNotice, setPreviewNotice] = useState<string | null>(null);
  const memberLine =
    arrival.active_member_count > 1
      ? `${arrival.active_member_count} members`
      : "Just getting started";
  const hostLine = arrival.founder_name
    ? `Hosted by ${arrival.founder_name} · ${memberLine}`
    : memberLine;

  const openPoint = (point: OnboardingStartingPoint) => {
    if (arrival.is_preview) {
      if (point.target.kind === "app") {
        setPreviewNotice(`Opens ${point.target.name} in a new tab for new members.`);
      } else if (point.target.kind === "channel") {
        setPreviewNotice(`Takes new members straight to #${point.target.name}.`);
      } else if (point.target.kind === "events") {
        setPreviewNotice("Takes new members straight to Events.");
      } else {
        setPreviewNotice("Takes new members straight to Courses & Knowledge.");
      }
      return;
    }

    if (point.target.kind === "channel") {
      props.onOpenChannelByName?.(point.target.name);
      return;
    }
    if (point.target.kind === "knowledge") {
      props.onOpenKnowledge?.();
      return;
    }
    if (point.target.kind === "events") {
      props.onOpenEvents?.();
      return;
    }
    if (point.target.kind === "app") {
      window.open(point.target.url, "_blank", "noopener,noreferrer");
    }
  };

  const askPrompt = (prompt: string) => {
    if (arrival.is_preview) {
      setPreviewNotice("Opens a 1:1 Q&A with Guide using this starter question.");
      return;
    }
    props.onAskPrompt?.(prompt);
  };

  return (
    <section
      className={`kit-honb${arrival.is_preview ? " is-preview" : ""}`}
      aria-label={`Welcome to ${arrival.community_name}`}
    >
      <div className="kit-honb-head">
        <UserAvatar
          className="kit-honb-av"
          imageUrl={arrival.founder_avatar_url}
          name={arrival.founder_name ?? arrival.community_name}
          alt={arrival.founder_name ?? arrival.community_name}
        />
        <div className="kit-honb-meta">
          <p className="kit-honb-title">{arrival.welcome_headline}</p>
          <p className="kit-honb-sub">{hostLine}</p>
        </div>
        {arrival.is_preview ? (
          <span className="kit-honb-badge">New member preview</span>
        ) : null}
      </div>

      <p className="kit-honb-body">{arrival.welcome_body}</p>

      {arrival.starting_points.length > 0 ? (
        <div className="kit-honb-section">
          <h3 className="kit-honb-eyebrow">Start here</h3>
          <div className={cx("nlist")}>
            {arrival.starting_points.map((point) => {
              const detail = point.when
                ? `${point.detail} · ${formatMomentWhen(point.when)}`
                : point.detail;
              return (
                <div className={cx("nrow")} key={point.key}>
                  <button
                    type="button"
                    className={cx("nhead")}
                    onClick={() => openPoint(point)}
                  >
                    <span className={cx("nicon")}>
                      <StartingPointIcon kind={point.kind} />
                    </span>
                    <span className={cx("ntext")}>
                      <b>{point.title}</b>
                      <span>{detail}</span>
                    </span>
                    <span className="kit-honb-arrow" aria-hidden="true">
                      <ArrowRight size={15} strokeWidth={1.7} />
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {arrival.agent_on && arrival.starter_prompts.length > 0 ? (
        <div className="kit-honb-section">
          <h3 className="kit-honb-eyebrow">
            <Sparkles size={12} strokeWidth={1.8} aria-hidden="true" />
            Ask Guide
          </h3>
          <div className="kit-honb-prompts">
            {arrival.starter_prompts.map((item) => (
              <button
                key={item.label}
                type="button"
                className="kit-honb-prompt"
                onClick={() => askPrompt(item.prompt)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {previewNotice ? (
        <p className="kit-honb-notice" role="status">
          {previewNotice}
        </p>
      ) : null}

      {props.onDismiss ? (
        <div className="kit-honb-foot">
          <button
            type="button"
            className="kit-honb-dismiss"
            onClick={props.onDismiss}
          >
            {props.dismissLabel ?? (arrival.is_preview ? "Close preview" : "Got it · Hide")}
          </button>
        </div>
      ) : null}
    </section>
  );
}
