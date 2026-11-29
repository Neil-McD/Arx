// Design System v1 — the guide's warm welcome (docs/specs/community-onboarding-v1.md).
//
// The community's guide introduces itself under the community's banner: who
// it is, what it will do for the member, then one easy question. It listens,
// shows what it picked up as it goes, and hands the member into the community.
import { Fragment, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, ArrowUp, Lock, Sparkles, X } from "lucide-react";
import { StableFramedMedia } from "../../../../shared/StableFramedMedia";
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

function GuideMark(props: { size: "large" | "small" }) {
  return (
    <span className={`kit-concierge-mark is-${props.size}`} aria-hidden="true">
      <Sparkles size={props.size === "large" ? 22 : 14} strokeWidth={1.7} />
    </span>
  );
}

function Paragraphs(props: { text: string }) {
  const parts = props.text.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  return (
    <>
      {parts.map((part, idx) => (
        <p key={idx}>{part}</p>
      ))}
    </>
  );
}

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
  }, [messages, thinking, readyToSave, shareIntro, facts.length]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const hasUserReplied = messages.some((m) => m.role === "user");
  const founderFirst = arrival.founder_name?.trim().split(/\s+/)[0] || null;
  const memberLine =
    arrival.active_member_count > 1 ? `${arrival.active_member_count} members` : "Just getting started";
  const guideName = `${arrival.community_name}'s guide`;
  const closeLabel = arrival.is_preview ? "Close preview" : "Maybe later";

  const sendMessage = async (rawText: string) => {
    const clean = rawText.trim().slice(0, MAX_ONBOARDING_CHAT_MESSAGE_LENGTH);
    if (!clean || thinking || submitting) return;

    const nextMessages: OnboardingChatMessage[] = [...messages, { role: "user", text: clean }];
    setMessages(nextMessages);
    setInput("");
    setError(null);
    setPreviewDone(null);
    setThinking(true);

    try {
      let result: OnboardingChatTurnResult;
      if (arrival.is_preview || !props.onSendChatTurn) {
        const userOnly = nextMessages.filter((m) => m.role === "user").map((m) => m.text);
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
          if (result.ready_to_save) {
            return result.facts.slice(0, 3);
          }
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
      setError("I couldn't answer just now. Try again, or head into the community.");
    } finally {
      setThinking(false);
    }
  };

  const handleSaveAndEnter = async () => {
    if (submitting) return;
    const cleanedFacts = facts
      .map((f) => ({ ...f, body: f.body.trim().slice(0, MAX_ONBOARDING_FACT_BODY_LENGTH) }))
      .filter((f) => f.body.length > 0);
    const postIntro = shareIntro && introDraft.trim().length > 0;

    if (arrival.is_preview) {
      const notes = `${cleanedFacts.length} ${cleanedFacts.length === 1 ? "note" : "notes"}`;
      setPreviewDone(
        postIntro
          ? `Preview only. A real member would save ${notes}, get their start plan on Home, and post their hello in #${arrival.intro_channel_name}. Nothing was saved.`
          : `Preview only. A real member would save ${notes} and get their start plan on Home. Nothing was saved.`,
      );
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant")?.text;
      await props.onComplete({
        facts: cleanedFacts,
        startingPlanSteps: planSteps,
        postIntro,
        introPostText: postIntro ? introDraft.trim() : null,
        closingReply: lastAssistant ?? null,
        chatMessages: messages,
      });
    } catch {
      setError("I couldn't save that just now. Try again.");
      setSubmitting(false);
    }
  };

  const showIntroOption =
    arrival.intro_post_enabled &&
    Boolean(arrival.intro_channel_name) &&
    !arrival.intro_posted &&
    introDraft.trim().length > 0;

  const lastAssistantIndex = messages.reduce((last, m, idx) => (m.role === "assistant" ? idx : last), -1);
  const removeFact = (kind: OnboardingFactDraft["kind"]) =>
    setFacts((prev) => prev.filter((entry) => entry.kind !== kind));

  const banner = (
    <div className="kit-concierge-banner">
      {arrival.community_banner_url ? (
        <StableFramedMedia
          className="kit-concierge-banner-img"
          imageUrl={arrival.community_banner_url}
          alt=""
          fallback={null}
        />
      ) : null}
      <span className="kit-concierge-place">
        <UserAvatar
          className="kit-concierge-place-av"
          imageUrl={arrival.community_avatar_url}
          name={arrival.community_name}
          alt=""
        />
        <span>
          {arrival.community_name} · {memberLine}
        </span>
        {arrival.is_preview ? <em>Preview</em> : null}
      </span>
    </div>
  );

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
        <div
          className={`kit-concierge-sheet${hasUserReplied ? " is-talking" : " is-hello"}${thinking ? " is-thinking" : ""}`}
        >
          <button
            type="button"
            className="kit-concierge-close"
            aria-label={closeLabel}
            disabled={submitting}
            onClick={props.onSkip}
          >
            <X size={16} strokeWidth={1.8} />
          </button>

          {hasUserReplied ? (
            <div className="kit-concierge-mini">
              <GuideMark size="small" />
              <div className="kit-concierge-who">
                <b>{guideName}</b>
                <span>{founderFirst ? `set up by ${founderFirst}` : memberLine}</span>
              </div>
            </div>
          ) : (
            banner
          )}

          <div className="kit-concierge-thread" ref={threadRef}>
            {!hasUserReplied ? (
              <div className="kit-concierge-intro">
                <GuideMark size="large" />
                <div className="kit-concierge-who is-inline">
                  <b>{guideName}</b>
                  {founderFirst ? (
                    <span>
                      · set up by
                      <UserAvatar
                        className="kit-concierge-host-av"
                        imageUrl={arrival.founder_avatar_url}
                        name={arrival.founder_name ?? founderFirst}
                        alt=""
                      />
                      {founderFirst}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {messages.map((msg, idx) => (
              <Fragment key={idx}>
                {msg.role === "user" ? (
                  <div className="kit-concierge-said">
                    <span>{msg.text}</span>
                  </div>
                ) : (
                  <div className={`kit-concierge-say${idx === lastAssistantIndex ? " is-latest" : ""}`}>
                    <Paragraphs text={msg.text} />
                  </div>
                )}
                {idx === lastAssistantIndex && facts.length > 0 && !readyToSave ? (
                  <div className="kit-concierge-learned" aria-label="What your guide picked up">
                    {facts.map((fact) => (
                      <span key={fact.kind}>{fact.body}</span>
                    ))}
                  </div>
                ) : null}
              </Fragment>
            ))}

            {thinking ? (
              <div className="kit-concierge-thinking" role="status" aria-label="Your guide is thinking">
                <i />
                <i />
                <i />
              </div>
            ) : null}

            {readyToSave ? (
              <div className="kit-concierge-handoff">
                {facts.length > 0 ? (
                  <div className="kit-concierge-remember">
                    <div className="kit-concierge-lab">
                      <span>What I'll remember</span>
                      <button
                        type="button"
                        className="kit-concierge-link"
                        onClick={() => setEditingFacts((open) => !open)}
                      >
                        {editingFacts ? "Done" : "Edit"}
                      </button>
                    </div>
                    {facts.map((fact) => (
                      <div className="kit-concierge-fact" key={fact.kind}>
                        {editingFacts ? (
                          <input
                            type="text"
                            className="kit-concierge-input"
                            aria-label={fact.label}
                            maxLength={MAX_ONBOARDING_FACT_BODY_LENGTH}
                            value={fact.body}
                            onChange={(event) =>
                              setFacts((prev) =>
                                prev.map((entry) =>
                                  entry.kind === fact.kind ? { ...entry, body: event.target.value } : entry,
                                ),
                              )
                            }
                          />
                        ) : (
                          <span>{fact.body}</span>
                        )}
                        <button
                          type="button"
                          className="kit-concierge-fact-x"
                          aria-label={`Forget ${fact.label.toLowerCase()}`}
                          onClick={() => removeFact(fact.kind)}
                        >
                          <X size={13} />
                        </button>
                      </div>
                    ))}
                    <p className="kit-concierge-note">
                      {founderFirst ? `${founderFirst} and I can see these.` : "Your host and I can see these."} Your chat
                      stays between us.
                    </p>
                  </div>
                ) : null}

                {showIntroOption ? (
                  <div className="kit-concierge-hello">
                    <label>
                      <input
                        type="checkbox"
                        checked={shareIntro}
                        onChange={(event) => setShareIntro(event.target.checked)}
                      />
                      <span>Say hi in #{arrival.intro_channel_name} for me</span>
                    </label>
                    {shareIntro ? (
                      <textarea
                        className="kit-concierge-textarea"
                        rows={3}
                        aria-label="Your hello"
                        maxLength={MAX_ONBOARDING_INTRO_LENGTH}
                        value={introDraft}
                        onChange={(event) => setIntroDraft(event.target.value)}
                      />
                    ) : null}
                  </div>
                ) : null}

                {previewDone ? (
                  <p className="kit-concierge-status" role="status">
                    {previewDone}
                  </p>
                ) : null}

                {previewDone ? (
                  <button type="button" className="kit-concierge-go" onClick={props.onSkip}>
                    Close preview
                  </button>
                ) : (
                  <button
                    type="button"
                    className="kit-concierge-go"
                    disabled={submitting || thinking}
                    onClick={() => void handleSaveAndEnter()}
                  >
                    {submitting ? "Going in…" : "Go in"}
                    <ArrowRight size={15} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                )}
                <p className="kit-concierge-bye">I'm in the Guide tab whenever you need me.</p>
              </div>
            ) : null}
          </div>

          {!readyToSave ? (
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
                  aria-label="Your answer"
                  maxLength={MAX_ONBOARDING_CHAT_MESSAGE_LENGTH}
                  disabled={thinking || submitting}
                  value={input}
                  placeholder="Tell me in your own words…"
                  onChange={(event) => setInput(event.target.value)}
                />
                <button
                  type="submit"
                  className="kit-concierge-send"
                  aria-label="Send"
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

              <div className="kit-concierge-foot">
                <span>
                  <Lock size={12} strokeWidth={2} aria-hidden="true" />
                  Just between us. You choose what I remember.
                </span>
                <button type="button" className="kit-concierge-link" disabled={submitting} onClick={props.onSkip}>
                  {closeLabel}
                </button>
              </div>
            </div>
          ) : error ? (
            <div className="kit-concierge-dock">
              <p className="kit-concierge-error" role="alert">
                {error}
              </p>
            </div>
          ) : null}
        </div>
      </div>
    </KitApp>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : null;
}
