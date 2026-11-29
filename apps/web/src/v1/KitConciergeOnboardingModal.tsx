// Design System v1 — Chat-centric Chief of Staff Welcome Pop-Up
// (docs/specs/community-onboarding-v1.md).
//
// Centers focus on Day 0 with a real human conversation: the Chief of Staff
// welcomes the member, listens naturally, orients them to the right starting
// point, and quietly takes structured notes for their community profile,
// Member Board, and Daily Founder Brief.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, ArrowUp, X } from "lucide-react";
import { UserAvatar } from "../../../../shared/UserAvatar";
import {
  buildFallbackOnboardingChatReply,
  MAX_ONBOARDING_CHAT_MESSAGE_LENGTH,
  MAX_ONBOARDING_FACT_BODY_LENGTH,
  MAX_ONBOARDING_INTRO_LENGTH,
  type CommunityOnboardingArrival,
  type OnboardingChatMessage,
  type OnboardingChatTurnResult,
  type OnboardingFactDraft,
  type OnboardingPersistedPlanStep,
} from "../../../../shared/communityOnboarding";
import { KitApp } from "./kit";
import "./KitConciergeOnboardingModal.css";

export function KitConciergeOnboardingModal(props: {
  arrival: CommunityOnboardingArrival;
  onSendChatTurn?: (messages: OnboardingChatMessage[]) => Promise<OnboardingChatTurnResult>;
  onComplete: (payload: {
    facts: OnboardingFactDraft[];
    startingPlanSteps: OnboardingPersistedPlanStep[];
    postIntro: boolean;
    introPostText: string | null;
    closingReply: string | null;
    chatMessages: OnboardingChatMessage[];
  }) => Promise<void>;
  onSkip: () => void;
}) {
  const { arrival } = props;
  const [messages, setMessages] = useState<OnboardingChatMessage[]>(() => [
    { role: "assistant", text: arrival.concierge_opening },
  ]);
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
  const [facts, setFacts] = useState<OnboardingFactDraft[]>([]);
  const [readyToSave, setReadyToSave] = useState(false);
  const [editingFacts, setEditingFacts] = useState(false);
  const [planSteps, setPlanSteps] = useState<OnboardingPersistedPlanStep[]>([]);
  const [introDraft, setIntroDraft] = useState("");
  const [shareIntro, setShareIntro] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewDone, setPreviewDone] = useState<string | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) {
        props.onSkip();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [submitting, props.onSkip]);

  useEffect(() => {
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, thinking, readyToSave, shareIntro]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const hasUserReplied = messages.some((m) => m.role === "user");
  const memberLine =
    arrival.active_member_count > 1
      ? `${arrival.active_member_count} members`
      : "Just getting started";
  const hostLine = arrival.founder_name
    ? `Hosted by ${arrival.founder_name} · ${memberLine}`
    : memberLine;

  const sendMessage = async (rawText: string) => {
    const clean = rawText.trim().slice(0, MAX_ONBOARDING_CHAT_MESSAGE_LENGTH);
    if (!clean || thinking || submitting) return;

    const nextMessages: OnboardingChatMessage[] = [
      ...messages,
      { role: "user", text: clean },
    ];
    setMessages(nextMessages);
    setInput("");
    setError(null);
    setPreviewDone(null);
    setThinking(true);

    try {
      let result: OnboardingChatTurnResult;
      if (arrival.is_preview || !props.onSendChatTurn) {
        const userOnly = nextMessages
          .filter((m) => m.role === "user")
          .map((m) => m.text);
        result = buildFallbackOnboardingChatReply({
          memberFirstName: arrival.member_first_name,
          communityName: arrival.community_name,
          userMessages: userOnly,
          startingPoints: arrival.starting_points,
          introChannelName: arrival.intro_channel_name,
          introPostEnabled: arrival.intro_post_enabled && !arrival.intro_posted,
        });
      } else {
        result = await props.onSendChatTurn(nextMessages);
      }

      setMessages((prev) => [...prev, { role: "assistant", text: result.reply }]);
      if (result.facts.length > 0) {
        setFacts((prev) => {
          const byKind = new Map(prev.map((f) => [f.kind, f]));
          for (const next of result.facts) {
            byKind.set(next.kind, next);
          }
          return Array.from(byKind.values()).slice(0, 3);
        });
      }
      if (result.starting_plan.length > 0) {
        setPlanSteps(result.starting_plan);
      }
      if (result.intro_draft && !introDraft) {
        setIntroDraft(result.intro_draft);
      }
      if (result.ready_to_save) {
        setReadyToSave(true);
      }
    } catch {
      setError("Couldn't reach your Guide right now. Try again or continue to the community.");
    } finally {
      setThinking(false);
    }
  };

  const handleSaveAndEnter = async () => {
    if (submitting) return;
    const cleanedFacts = facts
      .map((f) => ({
        ...f,
        body: f.body.trim().slice(0, MAX_ONBOARDING_FACT_BODY_LENGTH),
      }))
      .filter((f) => f.body.length > 0);

    if (arrival.is_preview) {
      setPreviewDone(
        shareIntro && introDraft.trim()
          ? `Preview complete — for a real member this saves ${cleanedFacts.length} profile ${cleanedFacts.length === 1 ? "note" : "notes"}, updates their Member Board & Daily Brief, and posts their hello to #${arrival.intro_channel_name}. Nothing was saved.`
          : `Preview complete — for a real member this saves ${cleanedFacts.length} profile ${cleanedFacts.length === 1 ? "note" : "notes"} across all three lenses and adds their starting steps to Home. Nothing was saved.`,
      );
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const lastAssistant = [...messages]
        .reverse()
        .find((m) => m.role === "assistant")?.text;
      await props.onComplete({
        facts: cleanedFacts,
        startingPlanSteps: planSteps,
        postIntro: shareIntro && introDraft.trim().length > 0,
        introPostText: shareIntro && introDraft.trim().length > 0 ? introDraft.trim() : null,
        closingReply: lastAssistant ?? null,
        chatMessages: messages,
      });
    } catch {
      setError("Couldn't save your notes right now. Try again.");
      setSubmitting(false);
    }
  };

  const showIntroOption =
    arrival.intro_post_enabled &&
    Boolean(arrival.intro_channel_name) &&
    !arrival.intro_posted &&
    introDraft.trim().length > 0;

  const modal = (
    <KitApp view="home" part="palette">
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
        <div className="kit-concierge-sheet">
          <div className="kit-concierge-top">
            <UserAvatar
              className="kit-concierge-av"
              imageUrl={arrival.founder_avatar_url}
              name={arrival.founder_name ?? arrival.community_name}
              alt={arrival.founder_name ?? arrival.community_name}
            />
            <div className="kit-concierge-meta">
              <h2 className="kit-concierge-title">{arrival.welcome_headline}</h2>
              <p className="kit-concierge-sub">
                {arrival.is_preview ? `New member preview · ${hostLine}` : hostLine}
              </p>
            </div>
            <button
              type="button"
              className="kit-concierge-close"
              aria-label={arrival.is_preview ? "Close preview" : "Maybe later"}
              disabled={submitting}
              onClick={props.onSkip}
            >
              <X size={16} strokeWidth={1.8} />
            </button>
          </div>

          <div className="kit-concierge-thread" ref={threadRef}>
            {messages.map((msg, idx) => (
              <div
                key={idx}
                className={`kit-concierge-bubble ${msg.role === "user" ? "is-user" : "is-assistant"}`}
              >
                {msg.text}
              </div>
            ))}

            {thinking ? (
              <div className="kit-concierge-thinking" role="status">
                Thinking…
              </div>
            ) : null}

            {readyToSave ? (
              <div className="kit-concierge-notes">
                <div className="kit-concierge-notes-head">
                  <span>
                    Saved to your profile here so {arrival.founder_name ? arrival.founder_name.split(" ")[0] : "your host"} & Guide can help you win (edit or remove anytime):
                  </span>
                  {facts.length > 0 ? (
                    <button
                      type="button"
                      className="kit-concierge-notes-edit"
                      onClick={() => setEditingFacts((open) => !open)}
                    >
                      {editingFacts ? "Done" : "Edit"}
                    </button>
                  ) : null}
                </div>

                {facts.length > 0 ? (
                  editingFacts ? (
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
                  )
                ) : null}

                {showIntroOption ? (
                  <>
                    <label className="kit-concierge-intro-toggle">
                      <input
                        type="checkbox"
                        checked={shareIntro}
                        onChange={(event) => setShareIntro(event.target.checked)}
                      />
                      <span>Also share a quick hello in #{arrival.intro_channel_name}</span>
                    </label>
                    {shareIntro ? (
                      <textarea
                        className="kit-concierge-textarea"
                        rows={3}
                        maxLength={MAX_ONBOARDING_INTRO_LENGTH}
                        value={introDraft}
                        onChange={(event) => setIntroDraft(event.target.value)}
                      />
                    ) : null}
                  </>
                ) : null}

                {previewDone ? (
                  <p className="kit-concierge-status" role="status">
                    {previewDone}
                  </p>
                ) : null}

                <div className="kit-concierge-notes-actions">
                  {previewDone ? (
                    <button
                      type="button"
                      className="kit-concierge-btn is-primary"
                      onClick={props.onSkip}
                    >
                      Close preview
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="kit-concierge-btn is-primary"
                      disabled={submitting || thinking}
                      onClick={() => void handleSaveAndEnter()}
                    >
                      {submitting
                        ? "Saving…"
                        : shareIntro
                          ? "Post hello & enter"
                          : "Save & enter community"}
                      <ArrowRight size={14} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            ) : null}
          </div>

          <div className="kit-concierge-dock">
            {!hasUserReplied && arrival.concierge_quick_replies.length > 0 ? (
              <div className="kit-concierge-quick">
                {arrival.concierge_quick_replies.map((reply) => (
                  <button
                    key={reply}
                    type="button"
                    className="kit-concierge-chip"
                    disabled={thinking || submitting}
                    onClick={() => void sendMessage(reply)}
                  >
                    {reply}
                  </button>
                ))}
              </div>
            ) : null}

            <form
              className="kit-concierge-form"
              onSubmit={(event) => {
                event.preventDefault();
                void sendMessage(input);
              }}
            >
              <input
                ref={inputRef}
                type="text"
                className="kit-concierge-input"
                maxLength={MAX_ONBOARDING_CHAT_MESSAGE_LENGTH}
                disabled={thinking || submitting}
                value={input}
                placeholder={
                  hasUserReplied
                    ? "Reply or ask anything else…"
                    : "Reply like you're texting a host…"
                }
                onChange={(event) => setInput(event.target.value)}
              />
              <button
                type="submit"
                className="kit-concierge-send"
                aria-label="Send reply"
                disabled={thinking || submitting || !input.trim()}
              >
                <ArrowUp size={16} strokeWidth={2.2} />
              </button>
            </form>

            {error ? (
              <p className="kit-concierge-error" role="alert">
                {error}
              </p>
            ) : null}

            <div className="kit-concierge-subfoot">
              <span>Your chat stays private — only confirmed notes are shared.</span>
              <button
                type="button"
                className="kit-concierge-btn is-quiet"
                disabled={submitting}
                onClick={props.onSkip}
              >
                {arrival.is_preview ? "Close preview" : "Maybe later"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </KitApp>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : null;
}
