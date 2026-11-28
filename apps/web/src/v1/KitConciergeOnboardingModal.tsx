// Design System v1 — Chief of Staff Welcome Concierge Pop-Up
// (docs/specs/community-onboarding-v1.md, Slice 2).
//
// Beat 1: Warm arrival + 2-3 quick community-tailored questions (3 taps or free text).
// Beat 2: Personalized starting plan + optional editable intro post + transparent
// editable People Facts pills that confirm cleanly into the member ontology.
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, BookOpen, CalendarDays, ExternalLink, MessageSquare, Sparkles, X } from "lucide-react";
import { UserAvatar } from "../../../../shared/UserAvatar";
import {
  MAX_ONBOARDING_FACT_BODY_LENGTH,
  MAX_ONBOARDING_INTRO_LENGTH,
  synthesizeMemberOnboardingPlan,
  type CommunityOnboardingArrival,
  type OnboardingFactDraft,
  type OnboardingPersistedPlanStep,
} from "../../../../shared/communityOnboarding";
import { cx, KitApp } from "./kit";
import "./KitConciergeOnboardingModal.css";

function StepIcon({ kind }: { kind: OnboardingPersistedPlanStep["kind"] }) {
  if (kind === "course") return <BookOpen size={15} strokeWidth={1.7} aria-hidden="true" />;
  if (kind === "event") return <CalendarDays size={15} strokeWidth={1.7} aria-hidden="true" />;
  if (kind === "app") return <ExternalLink size={15} strokeWidth={1.7} aria-hidden="true" />;
  return <MessageSquare size={15} strokeWidth={1.7} aria-hidden="true" />;
}

export function KitConciergeOnboardingModal(props: {
  arrival: CommunityOnboardingArrival;
  onComplete: (payload: {
    facts: OnboardingFactDraft[];
    startingPlanSteps: OnboardingPersistedPlanStep[];
    postIntro: boolean;
    introPostText: string | null;
  }) => Promise<void>;
  onSkip: () => void;
}) {
  const { arrival } = props;
  const [beat, setBeat] = useState<1 | 2>(1);
  const [answersByKey, setAnswersByKey] = useState<Record<string, string>>({});
  const [facts, setFacts] = useState<OnboardingFactDraft[]>([]);
  const [editingFacts, setEditingFacts] = useState(false);
  const [planSteps, setPlanSteps] = useState<OnboardingPersistedPlanStep[]>([]);
  const [headlineNote, setHeadlineNote] = useState("");
  const [introText, setIntroText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewDone, setPreviewDone] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) {
        props.onSkip();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [submitting, props.onSkip]);

  const hasAnyAnswer = useMemo(
    () =>
      arrival.questions.some(
        (q) => String(answersByKey[q.key] ?? "").trim().length > 0,
      ),
    [arrival.questions, answersByKey],
  );

  const memberLine =
    arrival.active_member_count > 1
      ? `${arrival.active_member_count} members`
      : "Just getting started";
  const hostLine = arrival.founder_name
    ? `Hosted by ${arrival.founder_name} · ${memberLine}`
    : memberLine;

  const handleBuildPlan = () => {
    const answerList = arrival.questions
      .map((q) => ({
        key: q.key,
        kind: q.kind,
        answer: String(answersByKey[q.key] ?? "").trim(),
      }))
      .filter((entry) => entry.answer.length > 0);

    const synthesized = synthesizeMemberOnboardingPlan({
      memberFirstName: arrival.member_first_name,
      communityName: arrival.community_name,
      answers: answerList,
      startingPoints: arrival.starting_points,
      introChannelName: arrival.intro_channel_name,
      introPostEnabled: arrival.intro_post_enabled && !arrival.intro_posted,
    });

    setHeadlineNote(synthesized.headline_note);
    setFacts(synthesized.facts);
    setPlanSteps(synthesized.starting_plan);
    setIntroText(synthesized.intro_draft ?? "");
    setEditingFacts(false);
    setError(null);
    setPreviewDone(null);
    setBeat(2);
  };

  const handleFinish = async (postIntro: boolean) => {
    if (submitting) return;
    if (arrival.is_preview) {
      setPreviewDone(
        postIntro && introText.trim()
          ? `Preview complete — for a real member this saves ${facts.length} profile ${facts.length === 1 ? "fact" : "facts"} and posts their intro to #${arrival.intro_channel_name}. Nothing was saved or posted.`
          : `Preview complete — for a real member this saves ${facts.length} profile ${facts.length === 1 ? "fact" : "facts"} and adds their starting plan to Home. Nothing was saved.`,
      );
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const cleanedFacts = facts
        .map((f) => ({ ...f, body: f.body.trim().slice(0, MAX_ONBOARDING_FACT_BODY_LENGTH) }))
        .filter((f) => f.body.length > 0);
      await props.onComplete({
        facts: cleanedFacts,
        startingPlanSteps: planSteps,
        postIntro: postIntro && introText.trim().length > 0,
        introPostText: postIntro && introText.trim().length > 0 ? introText.trim() : null,
      });
    } catch {
      setError("Couldn't save your starting plan right now. Try again.");
      setSubmitting(false);
    }
  };

  const showIntroBox =
    arrival.intro_post_enabled &&
    Boolean(arrival.intro_channel_name) &&
    !arrival.intro_posted;

  const content = (
    <div
      className="kit-concierge-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Welcome to ${arrival.community_name}`}
      onClick={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          props.onSkip();
        }
      }}
    >
      <KitApp view="home" host={false} part="main">
        <div className="kit-concierge-sheet">
          <div className="kit-concierge-top">
            <UserAvatar
              className="kit-concierge-av"
              imageUrl={arrival.founder_avatar_url}
              name={arrival.founder_name ?? arrival.community_name}
              alt={arrival.founder_name ?? arrival.community_name}
            />
            <div className="kit-concierge-meta">
              <h2 className="kit-concierge-title">
                {beat === 1
                  ? arrival.welcome_headline
                  : arrival.member_first_name
                    ? `Your starting plan, ${arrival.member_first_name}`
                    : "Your starting plan"}
              </h2>
              <p className="kit-concierge-sub">
                {arrival.is_preview ? `New member preview · ${hostLine}` : hostLine}
              </p>
            </div>
            <button
              type="button"
              className="kit-concierge-close"
              aria-label={arrival.is_preview ? "Close preview" : "Skip for now"}
              disabled={submitting}
              onClick={props.onSkip}
            >
              <X size={16} strokeWidth={1.8} />
            </button>
          </div>

          {beat === 1 ? (
            <>
              <p className="kit-concierge-lead">{arrival.welcome_body}</p>

              <div className="kit-concierge-questions">
                {arrival.questions.map((question) => {
                  const currentValue = answersByKey[question.key] ?? "";
                  return (
                    <div className="kit-concierge-q" key={question.key}>
                      <label
                        className="kit-concierge-q-label"
                        htmlFor={`concierge-q-${question.key}`}
                      >
                        <span>{question.prompt}</span>
                        {question.optional ? (
                          <span className="kit-concierge-optional">Optional</span>
                        ) : null}
                      </label>
                      {question.chips.length > 0 ? (
                        <div className="kit-concierge-chips">
                          {question.chips.map((chip) => {
                            const selected = currentValue === chip;
                            return (
                              <button
                                key={chip}
                                type="button"
                                className={`kit-concierge-chip${selected ? " is-selected" : ""}`}
                                aria-pressed={selected}
                                onClick={() =>
                                  setAnswersByKey((prev) => ({
                                    ...prev,
                                    [question.key]: selected ? "" : chip,
                                  }))
                                }
                              >
                                {chip}
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                      <input
                        id={`concierge-q-${question.key}`}
                        type="text"
                        className="kit-concierge-input"
                        maxLength={MAX_ONBOARDING_FACT_BODY_LENGTH}
                        value={currentValue}
                        placeholder="Or write in your own words…"
                        onChange={(event) =>
                          setAnswersByKey((prev) => ({
                            ...prev,
                            [question.key]: event.target.value,
                          }))
                        }
                      />
                    </div>
                  );
                })}
              </div>

              <div className="kit-concierge-foot">
                <button
                  type="button"
                  className="kit-concierge-btn is-quiet"
                  onClick={props.onSkip}
                >
                  {arrival.is_preview ? "Close preview" : "Skip for now"}
                </button>
                <button
                  type="button"
                  className="kit-concierge-btn is-primary"
                  disabled={!hasAnyAnswer}
                  onClick={handleBuildPlan}
                >
                  <Sparkles size={14} strokeWidth={1.8} aria-hidden="true" />
                  Build my starting plan
                  <ArrowRight size={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="kit-concierge-lead">{headlineNote}</p>

              {planSteps.length > 0 ? (
                <div className="kit-concierge-section">
                  <h3 className="kit-concierge-eyebrow">Your first steps</h3>
                  <div className={cx("nlist")}>
                    {planSteps.map((step) => (
                      <div className={cx("nrow")} key={step.key}>
                        <div className={cx("nhead")}>
                          <span className={cx("nicon")}>
                            <StepIcon kind={step.kind} />
                          </span>
                          <span className={cx("ntext")}>
                            <b>{step.title}</b>
                            <span>{step.detail}</span>
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {showIntroBox ? (
                <div className="kit-concierge-section">
                  <h3 className="kit-concierge-eyebrow">
                    Optional · Introduce yourself in #{arrival.intro_channel_name}
                  </h3>
                  <textarea
                    className="kit-concierge-textarea"
                    rows={3}
                    maxLength={MAX_ONBOARDING_INTRO_LENGTH}
                    value={introText}
                    placeholder={`Write a quick hello for #${arrival.intro_channel_name}…`}
                    onChange={(event) => setIntroText(event.target.value)}
                  />
                </div>
              ) : null}

              {facts.length > 0 ? (
                <div className="kit-concierge-memory">
                  <div className="kit-concierge-memory-head">
                    <span>
                      Saved to your profile here so Guide & community know how to help
                      (edit or remove anytime):
                    </span>
                    <button
                      type="button"
                      className="kit-concierge-memory-edit"
                      onClick={() => setEditingFacts((open) => !open)}
                    >
                      {editingFacts ? "Done" : "Edit"}
                    </button>
                  </div>

                  {editingFacts ? (
                    <div className="kit-concierge-edit-facts">
                      {facts.map((fact) => (
                        <div className="kit-concierge-edit-row" key={fact.kind}>
                          <span>{fact.label}</span>
                          <input
                            type="text"
                            className="kit-concierge-input"
                            maxLength={MAX_ONBOARDING_FACT_BODY_LENGTH}
                            value={fact.body}
                            onChange={(event) =>
                              setFacts((prev) =>
                                prev.map((entry) =>
                                  entry.kind === fact.kind
                                    ? { ...entry, body: event.target.value }
                                    : entry,
                                ),
                              )
                            }
                          />
                          <button
                            type="button"
                            className="kit-concierge-pill-x"
                            aria-label={`Remove ${fact.label}`}
                            onClick={() =>
                              setFacts((prev) =>
                                prev.filter((entry) => entry.kind !== fact.kind),
                              )
                            }
                          >
                            <X size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="kit-concierge-pills">
                      {facts.map((fact) => (
                        <span className="kit-concierge-pill" key={fact.kind}>
                          <b>{fact.label}:</b>
                          <span>{fact.body}</span>
                          <button
                            type="button"
                            className="kit-concierge-pill-x"
                            aria-label={`Remove ${fact.label}`}
                            onClick={() =>
                              setFacts((prev) =>
                                prev.filter((entry) => entry.kind !== fact.kind),
                              )
                            }
                          >
                            <X size={13} />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ) : null}

              {error ? (
                <p className="kit-concierge-error" role="alert">
                  {error}
                </p>
              ) : null}

              {previewDone ? (
                <p className="kit-concierge-status" role="status">
                  {previewDone}
                </p>
              ) : null}

              <div className="kit-concierge-foot">
                <button
                  type="button"
                  className="kit-concierge-btn is-quiet"
                  disabled={submitting}
                  onClick={() => {
                    setPreviewDone(null);
                    setBeat(1);
                  }}
                >
                  <ArrowLeft size={14} strokeWidth={1.8} aria-hidden="true" />
                  Back
                </button>
                <div className="kit-concierge-actions">
                  {previewDone ? (
                    <button
                      type="button"
                      className="kit-concierge-btn is-primary"
                      onClick={props.onSkip}
                    >
                      Close preview
                    </button>
                  ) : showIntroBox && introText.trim().length > 0 ? (
                    <>
                      <button
                        type="button"
                        className="kit-concierge-btn"
                        disabled={submitting}
                        onClick={() => void handleFinish(false)}
                      >
                        Skip intro & enter
                      </button>
                      <button
                        type="button"
                        className="kit-concierge-btn is-primary"
                        disabled={submitting}
                        onClick={() => void handleFinish(true)}
                      >
                        {submitting ? "Saving…" : "Post intro & enter"}
                        <ArrowRight size={14} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="kit-concierge-btn is-primary"
                      disabled={submitting}
                      onClick={() => void handleFinish(false)}
                    >
                      {submitting ? "Saving…" : "Enter community"}
                      <ArrowRight size={14} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </KitApp>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : null;
}
