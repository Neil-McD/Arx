// Founder Settings -> New member welcome (docs/specs/community-onboarding-v1.md, Slice 1).
// Lets owners/admins preview the exact Day-0 member arrival card safely and
// optionally customize the welcome note in plain English.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  fetchCommunityOnboardingSettings,
  previewCommunityOnboardingArrival,
  updateCommunityOnboardingSettings,
} from "../../../../shared/cloudCommunityOnboardingGateway";
import {
  MAX_ONBOARDING_WELCOME_NOTE_LENGTH,
  normalizeOnboardingWelcomeNote,
  type CommunityOnboardingArrival,
  type CommunityOnboardingSettingsView,
} from "../../../../shared/communityOnboarding";
import { KitApp } from "../v1/kit";
import { KitOnboardingWelcome } from "../v1/KitOnboardingWelcome";
import { SettingsButton, SettingsGroup, SettingsRow } from "./SettingsRows";

export function CommunityOnboardingSettingsSection(props: {
  communityId: string;
  session: unknown;
  ensureSession: (session: any) => Promise<any | null>;
}) {
  const [settings, setSettings] = useState<CommunityOnboardingSettingsView | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewArrival, setPreviewArrival] = useState<CommunityOnboardingArrival | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSavedToast(false);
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
    if (!previewArrival) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPreviewArrival(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewArrival]);

  const savedNormalized = normalizeOnboardingWelcomeNote(settings?.welcome_note);
  const draftNormalized = normalizeOnboardingWelcomeNote(draftNote);
  const isDirty = Boolean(settings) && draftNormalized !== savedNormalized;

  const handleSave = async (nextNote: string | null) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setSavedToast(false);
    try {
      const session = await props.ensureSession(props.session);
      if (!session) throw new Error("not_signed_in");
      const updated = await updateCommunityOnboardingSettings({
        session,
        communityId: props.communityId,
        welcomeNote: nextNote,
      });
      setSettings(updated);
      setDraftNote(updated.welcome_note ?? "");
      setSavedToast(true);
    } catch {
      setError("Couldn't save your welcome note. Try again.");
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
      });
      setPreviewArrival(preview);
    } catch {
      setError("Couldn't open the member preview right now.");
    } finally {
      setPreviewLoading(false);
    }
  };

  const tierDescription =
    settings?.tier === "chief_of_staff"
      ? "New members get a guided welcome with your starting points and one-tap questions for Guide."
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
              "Saved. New members will see this on their first visit."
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
              setSavedToast(false);
            }}
          />
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 10 }}>
            <SettingsButton
              variant="primary"
              disabled={loading || saving || !isDirty}
              onClick={() => void handleSave(draftNote)}
            >
              {saving ? "Saving…" : "Save welcome note"}
            </SettingsButton>
            {savedNormalized || draftNormalized ? (
              <SettingsButton
                variant="quiet"
                disabled={loading || saving}
                onClick={() => void handleSave(null)}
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
      </SettingsGroup>

      {previewArrival && typeof document !== "undefined"
        ? createPortal(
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
        : null}
    </>
  );
}
