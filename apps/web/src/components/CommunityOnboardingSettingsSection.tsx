// Founder Settings -> New member welcome (docs/specs/community-onboarding-v1.md, Slices 1 & 2).
// Lets owners/admins preview the exact Day-0 member arrival experience safely
// (inline card on Free/Guide, full interactive Welcome Concierge Pop-Up on Chief
// of Staff), customize the welcome note, and on Chief of Staff customize the
// 2-3 concierge questions and optional intro post.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  fetchCommunityOnboardingSettings,
  previewCommunityOnboardingArrival,
  updateCommunityOnboardingSettings,
} from "../../../../shared/cloudCommunityOnboardingGateway";
import {
  MAX_ONBOARDING_QUESTION_PROMPT_LENGTH,
  MAX_ONBOARDING_WELCOME_NOTE_LENGTH,
  normalizeOnboardingWelcomeNote,
  type CommunityOnboardingArrival,
  type CommunityOnboardingSettingsView,
  type OnboardingQuestionConfig,
} from "../../../../shared/communityOnboarding";
import { KitApp } from "../v1/kit";
import { KitConciergeOnboardingModal } from "../v1/KitConciergeOnboardingModal";
import { KitOnboardingWelcome } from "../v1/KitOnboardingWelcome";
import {
  SettingsButton,
  SettingsGroup,
  SettingsRow,
  SettingsSelect,
  SettingsSwitch,
} from "./SettingsRows";

type EditableQuestion = {
  key: string;
  kind: OnboardingQuestionConfig["kind"];
  prompt: string;
  chipsText: string;
  optional?: boolean;
};

function toEditableQuestions(list: OnboardingQuestionConfig[]): EditableQuestion[] {
  return list.map((q) => ({
    key: q.key,
    kind: q.kind,
    prompt: q.prompt,
    chipsText: q.chips.join(", "),
    ...(q.optional ? { optional: true } : {}),
  }));
}

function fromEditableQuestions(list: EditableQuestion[]): OnboardingQuestionConfig[] {
  return list
    .map((q) => ({
      key: q.key,
      kind: q.kind,
      prompt: q.prompt.trim().slice(0, MAX_ONBOARDING_QUESTION_PROMPT_LENGTH),
      chips: q.chipsText
        .split(",")
        .map((chip) => chip.trim())
        .filter(Boolean)
        .slice(0, 5),
      ...(q.optional ? { optional: true } : {}),
    }))
    .filter((q) => q.prompt.length > 0);
}

export function CommunityOnboardingSettingsSection(props: {
  communityId: string;
  session: unknown;
  ensureSession: (session: any) => Promise<any | null>;
}) {
  const [settings, setSettings] = useState<CommunityOnboardingSettingsView | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [draftQuestions, setDraftQuestions] = useState<EditableQuestion[]>([]);
  const [questionsDirty, setQuestionsDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewArrival, setPreviewArrival] = useState<CommunityOnboardingArrival | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSavedToast(null);
    setPreviewArrival(null);
    setQuestionsDirty(false);
    void (async () => {
      try {
        const session = await props.ensureSession(props.session);
        if (!session || cancelled) return;
        const loaded = await fetchCommunityOnboardingSettings({
          session,
          communityId: props.communityId,
        });
        if (!cancelled) {
          setSettings(loaded);
          setDraftNote(loaded.welcome_note ?? "");
          setDraftQuestions(toEditableQuestions(loaded.questions));
        }
      } catch {
        if (!cancelled) setError("Couldn't load new member welcome settings.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [props.communityId]);

  useEffect(() => {
    if (!previewArrival || previewArrival.mode === "concierge_popup") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPreviewArrival(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewArrival]);

  const savedNormalized = normalizeOnboardingWelcomeNote(settings?.welcome_note);
  const draftNormalized = normalizeOnboardingWelcomeNote(draftNote);
  const isNoteDirty = Boolean(settings) && draftNormalized !== savedNormalized;
  const isChiefOfStaff = settings?.tier === "chief_of_staff" && settings?.agent_on;

  const persistSettings = async (
    patch: {
      welcomeNote?: string | null;
      introPostEnabled?: boolean;
      introChannelId?: string | null;
      customQuestions?: OnboardingQuestionConfig[] | null;
    },
    toastMessage: string,
  ) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setSavedToast(null);
    try {
      const session = await props.ensureSession(props.session);
      if (!session) throw new Error("not_signed_in");
      const updated = await updateCommunityOnboardingSettings({
        session,
        communityId: props.communityId,
        welcomeNote:
          patch.welcomeNote !== undefined ? patch.welcomeNote : (settings?.welcome_note ?? null),
        ...(patch.introPostEnabled !== undefined
          ? { introPostEnabled: patch.introPostEnabled }
          : {}),
        ...(patch.introChannelId !== undefined
          ? { introChannelId: patch.introChannelId }
          : {}),
        ...(patch.customQuestions !== undefined
          ? { customQuestions: patch.customQuestions }
          : {}),
      });
      setSettings(updated);
      setDraftNote(updated.welcome_note ?? "");
      setDraftQuestions(toEditableQuestions(updated.questions));
      setQuestionsDirty(false);
      setSavedToast(toastMessage);
    } catch {
      setError("Couldn't save your welcome settings. Try again.");
    } finally {
      setSaving(false);
    }
  };

  const handleOpenPreview = async () => {
    if (previewLoading) return;
    setPreviewLoading(true);
    setError(null);
    try {
      const session = await props.ensureSession(props.session);
      if (!session) throw new Error("not_signed_in");
      const preview = await previewCommunityOnboardingArrival({
        session,
        communityId: props.communityId,
        welcomeNoteOverride: draftNote,
        ...(isChiefOfStaff
          ? {
              introPostEnabledOverride: settings?.intro_post_enabled,
              ...(questionsDirty
                ? { customQuestionsOverride: fromEditableQuestions(draftQuestions) }
                : {}),
            }
          : {}),
      });
      setPreviewArrival(preview);
    } catch {
      setError("Couldn't open the member preview right now.");
    } finally {
      setPreviewLoading(false);
    }
  };

  const tierDescription = isChiefOfStaff
    ? "New members get a 30-second Welcome Concierge pop-up that learns their goals, builds a personal starting plan, and enriches your Member Board."
    : settings?.tier === "guide"
      ? "New members see a calm welcome card on Home with your starting points and one-tap Q&A with Guide."
      : "New members see a clean welcome card on Home with your best starting points.";

  return (
    <>
      <SettingsGroup label="New member welcome">
        <SettingsRow
          label="Welcome note"
          htmlFor="community-onboarding-welcome-note"
          stacked
          help={
            error ? (
              <span className="settings-v1-error" role="alert">
                {error}
              </span>
            ) : savedToast ? (
              savedToast
            ) : (
              `${tierDescription} Leave blank to use the automatic welcome written from your community details.`
            )
          }
        >
          <textarea
            id="community-onboarding-welcome-note"
            className="settings-v1-textarea"
            rows={3}
            maxLength={MAX_ONBOARDING_WELCOME_NOTE_LENGTH}
            disabled={loading || saving}
            value={draftNote}
            placeholder={
              settings?.default_welcome_note ??
              "Write a short, warm greeting for new members…"
            }
            onChange={(event) => {
              setDraftNote(event.target.value);
              setSavedToast(null);
            }}
          />
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 10 }}>
            <SettingsButton
              variant="primary"
              disabled={loading || saving || !isNoteDirty}
              onClick={() =>
                void persistSettings(
                  { welcomeNote: draftNote },
                  "Saved. New members will see this welcome on their first visit.",
                )
              }
            >
              {saving ? "Saving…" : "Save welcome note"}
            </SettingsButton>
            {savedNormalized || draftNormalized ? (
              <SettingsButton
                variant="quiet"
                disabled={loading || saving}
                onClick={() =>
                  void persistSettings(
                    { welcomeNote: null },
                    "Reset to automatic welcome note.",
                  )
                }
              >
                Use automatic welcome
              </SettingsButton>
            ) : null}
            <SettingsButton
              disabled={loading || previewLoading}
              onClick={() => void handleOpenPreview()}
            >
              {previewLoading ? "Loading preview…" : "Preview as new member"}
            </SettingsButton>
          </div>
        </SettingsRow>

        {isChiefOfStaff ? (
          <>
            <SettingsRow
              label="Optional intro post"
              help="Offers a one-click editable introduction draft at the end of onboarding. Never posted unless the member clicks post."
            >
              <SettingsSwitch
                label="Optional intro post"
                checked={settings?.intro_post_enabled ?? true}
                disabled={loading || saving}
                onChange={(checked) =>
                  void persistSettings(
                    { introPostEnabled: checked },
                    checked
                      ? "Optional intro draft enabled."
                      : "Optional intro draft turned off.",
                  )
                }
              />
            </SettingsRow>

            {settings?.intro_post_enabled &&
            settings.available_intro_channels.length > 0 ? (
              <SettingsRow
                label="Intro room"
                htmlFor="community-onboarding-intro-channel"
                help="Where new members' optional introductions are posted."
              >
                <SettingsSelect
                  id="community-onboarding-intro-channel"
                  value={settings.intro_channel_id ?? settings.available_intro_channels[0]?.id ?? ""}
                  disabled={loading || saving}
                  onChange={(event) =>
                    void persistSettings(
                      { introChannelId: event.target.value || null },
                      "Intro room updated.",
                    )
                  }
                >
                  {settings.available_intro_channels.map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      #{ch.name}
                    </option>
                  ))}
                </SettingsSelect>
              </SettingsRow>
            ) : null}

            <SettingsRow
              label="Concierge questions"
              stacked
              help="Asked in the 30-second Welcome Pop-Up to tailor each member's starting plan and populate their profile. Separate quick-pick options with commas."
            >
              <div style={{ display: "grid", gap: 12 }}>
                {draftQuestions.map((question, idx) => (
                  <div
                    key={question.key}
                    style={{
                      display: "grid",
                      gap: 6,
                      padding: 12,
                      borderRadius: 10,
                      border: "1px solid var(--line2, rgba(255,255,255,0.1))",
                    }}
                  >
                    <input
                      type="text"
                      className="settings-v1-input"
                      aria-label={`Question ${idx + 1}`}
                      maxLength={MAX_ONBOARDING_QUESTION_PROMPT_LENGTH}
                      disabled={loading || saving}
                      value={question.prompt}
                      placeholder={`Question ${idx + 1}`}
                      onChange={(event) => {
                        const value = event.target.value;
                        setDraftQuestions((prev) =>
                          prev.map((q) =>
                            q.key === question.key ? { ...q, prompt: value } : q,
                          ),
                        );
                        setQuestionsDirty(true);
                        setSavedToast(null);
                      }}
                    />
                    <input
                      type="text"
                      className="settings-v1-input"
                      aria-label={`Quick-pick options for question ${idx + 1}`}
                      disabled={loading || saving}
                      value={question.chipsText}
                      placeholder="Quick-pick options, separated by commas"
                      onChange={(event) => {
                        const value = event.target.value;
                        setDraftQuestions((prev) =>
                          prev.map((q) =>
                            q.key === question.key ? { ...q, chipsText: value } : q,
                          ),
                        );
                        setQuestionsDirty(true);
                        setSavedToast(null);
                      }}
                    />
                  </div>
                ))}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 10 }}>
                <SettingsButton
                  variant="primary"
                  disabled={loading || saving || !questionsDirty}
                  onClick={() =>
                    void persistSettings(
                      { customQuestions: fromEditableQuestions(draftQuestions) },
                      "Concierge onboarding questions saved.",
                    )
                  }
                >
                  {saving ? "Saving…" : "Save questions"}
                </SettingsButton>
                {!settings?.using_default_questions || questionsDirty ? (
                  <SettingsButton
                    variant="quiet"
                    disabled={loading || saving}
                    onClick={() =>
                      void persistSettings(
                        { customQuestions: [] },
                        "Reset concierge questions to automatic defaults.",
                      )
                    }
                  >
                    Use automatic questions
                  </SettingsButton>
                ) : null}
              </div>
            </SettingsRow>
          </>
        ) : null}
      </SettingsGroup>

      {previewArrival && previewArrival.mode === "concierge_popup" ? (
        <KitConciergeOnboardingModal
          arrival={previewArrival}
          onComplete={async () => {
            setPreviewArrival(null);
          }}
          onSkip={() => setPreviewArrival(null)}
        />
      ) : previewArrival && typeof document !== "undefined" ? (
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="New member welcome preview"
            onClick={(event) => {
              if (event.target === event.currentTarget) setPreviewArrival(null);
            }}
            style={{
              position: "fixed",
              inset: 0,
              zIndex: 1200,
              background: "rgba(0, 0, 0, 0.64)",
              backdropFilter: "blur(4px)",
              display: "grid",
              placeItems: "center",
              padding: "20px",
            }}
          >
            <div style={{ width: "100%", maxWidth: 620 }}>
              <KitApp view="home" host={false} part="main">
                <KitOnboardingWelcome
                  arrival={previewArrival}
                  onDismiss={() => setPreviewArrival(null)}
                  dismissLabel="Close preview"
                />
              </KitApp>
            </div>
          </div>,
          document.body,
        )
      ) : null}
    </>
  );
}
