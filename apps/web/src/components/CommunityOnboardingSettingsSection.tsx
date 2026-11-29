// Founder Settings -> New member welcome (docs/specs/community-onboarding-v1.md).
// Clean, minimal plain-English setup:
// - Welcome greeting (automatic default if blank)
// - What Chief of Staff should learn about new members (one plain-English line)
// - Optional intro hello toggle + room picker (Chief of Staff)
// - Safe live Preview as new member (centered solid overlay, zero writes)
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  fetchCommunityOnboardingSettings,
  previewCommunityOnboardingArrival,
  updateCommunityOnboardingSettings,
} from "../../../../shared/cloudCommunityOnboardingGateway";
import {
  MAX_ONBOARDING_LEARNING_FOCUS_LENGTH,
  MAX_ONBOARDING_WELCOME_NOTE_LENGTH,
  normalizeOnboardingLearningFocus,
  normalizeOnboardingWelcomeNote,
  type CommunityOnboardingArrival,
  type CommunityOnboardingSettingsView,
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

export function CommunityOnboardingSettingsSection(props: {
  communityId: string;
  session: unknown;
  ensureSession: (session: any) => Promise<any | null>;
}) {
  const [settings, setSettings] = useState<CommunityOnboardingSettingsView | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [draftFocus, setDraftFocus] = useState("");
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
          setDraftFocus(loaded.learning_focus ?? "");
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

  const savedNote = normalizeOnboardingWelcomeNote(settings?.welcome_note);
  const draftNoteNorm = normalizeOnboardingWelcomeNote(draftNote);
  const isNoteDirty = Boolean(settings) && draftNoteNorm !== savedNote;

  const savedFocus = normalizeOnboardingLearningFocus(settings?.learning_focus);
  const draftFocusNorm = normalizeOnboardingLearningFocus(draftFocus);
  const isFocusDirty = Boolean(settings) && draftFocusNorm !== savedFocus;

  const isChiefOfStaff = settings?.tier === "chief_of_staff" && settings?.agent_on;

  const persistSettings = async (
    patch: {
      welcomeNote?: string | null;
      learningFocus?: string | null;
      introPostEnabled?: boolean;
      introChannelId?: string | null;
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
        ...(patch.learningFocus !== undefined
          ? { learningFocus: patch.learningFocus }
          : {}),
        ...(patch.introPostEnabled !== undefined
          ? { introPostEnabled: patch.introPostEnabled }
          : {}),
        ...(patch.introChannelId !== undefined
          ? { introChannelId: patch.introChannelId }
          : {}),
      });
      setSettings(updated);
      setDraftNote(updated.welcome_note ?? "");
      setDraftFocus(updated.learning_focus ?? "");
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
              learningFocusOverride: draftFocus,
              introPostEnabledOverride: settings?.intro_post_enabled,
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
    ? "New members are greeted with a focused Welcome Chat where your Chief of Staff learns what they want to achieve, takes notes for your Member Board, and points them to the right first step."
    : settings?.tier === "guide"
      ? "New members see a calm welcome on Home with your starting points and one-tap Q&A with Guide."
      : "New members see a clean welcome on Home with your best starting points.";

  return (
    <>
      <SettingsGroup label="New member welcome">
        <SettingsRow
          label="Welcome greeting"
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
              `${tierDescription} Leave blank to use the automatic greeting.`
            )
          }
        >
          <textarea
            id="community-onboarding-welcome-note"
            className="settings-v1-textarea"
            rows={2}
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
                  "Saved. New members will see this greeting on their first visit.",
                )
              }
            >
              {saving ? "Saving…" : "Save greeting"}
            </SettingsButton>
            {savedNote || draftNoteNorm ? (
              <SettingsButton
                variant="quiet"
                disabled={loading || saving}
                onClick={() =>
                  void persistSettings(
                    { welcomeNote: null },
                    "Reset to automatic greeting.",
                  )
                }
              >
                Use automatic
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
              label="What to learn about new members"
              htmlFor="community-onboarding-learning-focus"
              stacked
              help="Tell your Chief of Staff in plain English what context helps you coach members best. It asks naturally in conversation and takes structured notes—no forms."
            >
              <textarea
                id="community-onboarding-learning-focus"
                className="settings-v1-textarea"
                rows={2}
                maxLength={MAX_ONBOARDING_LEARNING_FOCUS_LENGTH}
                disabled={loading || saving}
                value={draftFocus}
                placeholder={
                  settings?.default_learning_focus ??
                  "Learn what they're building, where they're stuck, and their 30-day goal."
                }
                onChange={(event) => {
                  setDraftFocus(event.target.value);
                  setSavedToast(null);
                }}
              />
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 10 }}>
                <SettingsButton
                  variant="primary"
                  disabled={loading || saving || !isFocusDirty}
                  onClick={() =>
                    void persistSettings(
                      { learningFocus: draftFocus },
                      "Saved what Chief of Staff learns during onboarding.",
                    )
                  }
                >
                  {saving ? "Saving…" : "Save"}
                </SettingsButton>
                {savedFocus || draftFocusNorm ? (
                  <SettingsButton
                    variant="quiet"
                    disabled={loading || saving}
                    onClick={() =>
                      void persistSettings(
                        { learningFocus: null },
                        "Reset to automatic onboarding focus.",
                      )
                    }
                  >
                    Use automatic
                  </SettingsButton>
                ) : null}
              </div>
            </SettingsRow>

            <SettingsRow
              label="Offer intro hello"
              help="Offers an opt-in drafted hello at the end of the Welcome Chat. Never posted unless the member checks the box and clicks post."
            >
              <SettingsSwitch
                label="Offer intro hello"
                checked={settings?.intro_post_enabled ?? true}
                disabled={loading || saving}
                onChange={(checked) =>
                  void persistSettings(
                    { introPostEnabled: checked },
                    checked
                      ? "Opt-in intro hello enabled."
                      : "Opt-in intro hello turned off.",
                  )
                }
              />
            </SettingsRow>

            {settings?.intro_post_enabled &&
            settings.available_intro_channels.length > 0 ? (
              <SettingsRow
                label="Intro room"
                htmlFor="community-onboarding-intro-channel"
                help="Where members' opt-in introductions are posted."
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
          <KitApp view="home" part="palette">
            <div
              className="kit-concierge-backdrop"
              role="dialog"
              aria-modal="true"
              aria-label="New member welcome preview"
              onClick={(event) => {
                if (event.target === event.currentTarget) setPreviewArrival(null);
              }}
            >
              <div style={{ width: "100%", maxWidth: 600 }}>
                <KitOnboardingWelcome
                  arrival={previewArrival}
                  onDismiss={() => setPreviewArrival(null)}
                  dismissLabel="Close preview"
                />
              </div>
            </div>
          </KitApp>,
          document.body,
        )
      ) : null}
    </>
  );
}
