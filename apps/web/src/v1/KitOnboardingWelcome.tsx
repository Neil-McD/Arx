// Design system v1 — per-community Day-0 Welcome & Orientation card
// (docs/specs/community-onboarding-v1.md, Slice 1).
//
// Reused identically on Member Home and in Founder Settings preview so what
// founders preview is pixel-identical to what new members see.
import { useState } from "react";
import { ArrowRight, BookOpen, CalendarDays, Check, ExternalLink, MessageSquare, Sparkles } from "lucide-react";
import { UserAvatar } from "../../../../shared/UserAvatar";
import { formatMomentWhen } from "../../../../shared/communityHomeMoments";
import type {
  CommunityOnboardingArrival,
  OnboardingPersistedPlanStep,
  OnboardingStartingPoint,
} from "../../../../shared/communityOnboarding";
import { cx } from "./kit";
import "./KitOnboardingWelcome.css";
import "./KitConciergeOnboardingModal.css";

function StartingPointIcon({ kind }: { kind: OnboardingStartingPoint["kind"] }) {
  if (kind === "course") return <BookOpen size={15} strokeWidth={1.7} aria-hidden="true" />;
  if (kind === "event") return <CalendarDays size={15} strokeWidth={1.7} aria-hidden="true" />;
  if (kind === "app") return <ExternalLink size={15} strokeWidth={1.7} aria-hidden="true" />;
  return <MessageSquare size={15} strokeWidth={1.7} aria-hidden="true" />;
}

export function KitOnboardingWelcome(props: {
  arrival: CommunityOnboardingArrival;
  onOpenChannelByName?: (channelName: string) => void;
  onOpenKnowledge?: (moduleId?: string) => void;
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
      } else if (point.target.moduleId) {
        setPreviewNotice("Opens the first unfinished lesson in this course.");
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
      props.onOpenKnowledge?.(point.target.moduleId);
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

  const intro = arrival.intro_post_enabled && !arrival.intro_posted
    ? arrival.starting_points.find(point => point.kind === "channel")
    : undefined;
  const eligible = arrival.starting_points.filter(point => point.kind !== "channel" || point === intro);
  const primary = eligible.find(point => point.primary) ?? intro ?? eligible[0];
  const otherPoints = eligible.filter(point => point !== primary);
  const pointButton = (point: OnboardingStartingPoint) => (
    <div className={cx("nrow")} key={point.key}>
      <button type="button" className={cx("nhead")} onClick={() => openPoint(point)}>
        <span className={cx("nicon")}><StartingPointIcon kind={point.kind} /></span>
        <span className={cx("ntext")}>
          <b>{point.title}</b>
          <span>{point === intro ? "Share what you’re working on and one thing you’d like help with."
            : point.when ? `${point.detail} · ${formatMomentWhen(point.when)}` : point.detail}</span>
        </span>
        <span className="kit-honb-arrow" aria-hidden="true">
          <ArrowRight size={15} strokeWidth={1.7} />
        </span>
      </button>
    </div>
  );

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

      {primary && (
        <div className="kit-honb-section">
          {!arrival.is_returning_member && <h3 className="kit-honb-eyebrow">Start here</h3>}
          <div className={cx("nlist")}>{pointButton(primary)}</div>
          {otherPoints.length > 0 && (
            <details className="kit-honb-more">
              <summary>More ways to get started</summary>
              <div className={cx("nlist")}>{otherPoints.map(pointButton)}</div>
            </details>
          )}
        </div>
      )}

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

// Calm one-line Home prompt shown if a Chief of Staff member skipped the
// Day-0 pop-up OR is an existing member who hasn't given the Guide context yet.
export function KitOnboardingSkippedPrompt(props: {
  returning?: boolean;
  onStart: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="kit-honb-skipped" role="region" aria-label="Finish getting oriented">
      <span className="kit-honb-skipped-text">
        <Sparkles size={14} strokeWidth={1.8} aria-hidden="true" />
        {props.returning
          ? "Tell your guide what you're working on — 30 sec"
          : "Chat 30 sec with Guide so we can tailor your start"}
      </span>
      <div className="kit-honb-skipped-actions">
        <button type="button" className="kit-honb-prompt" onClick={props.onStart}>
          Start chat
        </button>
        <button type="button" className="kit-honb-dismiss" onClick={props.onDismiss}>
          Hide
        </button>
      </div>
    </div>
  );
}

// Live "Your starting plan" checklist on Home after completing Chief of Staff
// onboarding so the pop-up and Home form one continuous path.
export function KitOnboardingActivePlan(props: {
  steps: OnboardingPersistedPlanStep[];
  onToggleStep: (stepKey: string, completed: boolean) => void;
  onOpenChannelByName?: (channelName: string) => void;
  onOpenKnowledge?: (moduleId?: string) => void;
  onOpenEvents?: () => void;
  onDismiss: () => void;
}) {
  if (props.steps.length === 0) return null;
  const doneCount = props.steps.filter((s) => Boolean(s.completed_at)).length;

  const openStep = (step: OnboardingPersistedPlanStep) => {
    if (step.target_kind === "channel" && step.target_value) {
      props.onOpenChannelByName?.(step.target_value);
      return;
    }
    if (step.target_kind === "knowledge") {
      props.onOpenKnowledge?.(step.target_value ?? undefined);
      return;
    }
    if (step.target_kind === "events") {
      if (!step.completed_at) props.onToggleStep(step.key, true);
      props.onOpenEvents?.();
      return;
    }
    if (step.target_kind === "app" && step.target_value) {
      if (!step.completed_at) props.onToggleStep(step.key, true);
      window.open(step.target_value, "_blank", "noopener,noreferrer");
    }
  };

  return (
    <section className="kit-honb" aria-label="Your starting plan">
      <div className="kit-honb-head">
        <div className="kit-honb-meta">
          <p className="kit-honb-title">Your starting plan</p>
          <p className="kit-honb-sub">
            {doneCount === props.steps.length
              ? "All starting steps checked off"
              : `${doneCount} of ${props.steps.length} done`}
          </p>
        </div>
      </div>

      <div className="kit-honb-section">
        <div className={cx("nlist")}>
          {props.steps.map((step) => {
            const done = Boolean(step.completed_at);
            return (
              <div className={cx("nrow")} key={step.key}>
                <div className="kit-honb-plan-row">
                  <button
                    type="button"
                    className={`kit-honb-check${done ? " is-done" : ""}`}
                    aria-pressed={done}
                    aria-label={done ? `Mark ${step.title} incomplete` : `Mark ${step.title} done`}
                    onClick={() => props.onToggleStep(step.key, !done)}
                  >
                    {done ? <Check size={13} strokeWidth={2.4} aria-hidden="true" /> : null}
                  </button>
                  <button
                    type="button"
                    className={`kit-honb-plan-btn${done ? " is-done" : ""}`}
                    onClick={() => openStep(step)}
                  >
                    <b>{step.title}</b>
                    <span>{step.detail}</span>
                  </button>
                  <span className="kit-honb-arrow" aria-hidden="true">
                    <ArrowRight size={15} strokeWidth={1.7} />
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="kit-honb-foot">
        <button type="button" className="kit-honb-dismiss" onClick={props.onDismiss}>
          Hide starting plan
        </button>
      </div>
    </section>
  );
}
