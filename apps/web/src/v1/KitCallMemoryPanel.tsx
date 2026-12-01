import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { Check, ExternalLink, FileText, Trash2, Upload } from "lucide-react";
import {
  deleteCloudEventCallMemory,
  getCloudEventCallMemory,
  postCloudEventCallRecap,
  saveCloudEventCallMemory,
  skipCloudEventCallRecap,
  transcribeCloudCallAudio,
} from "../../../../shared/cloudCommunityCallMemoryGateway";
import {
  CALL_AUDIO_MAX_BYTES,
  CALL_RECAP_POST_EDIT_MAX_CHARS,
  CALL_TRANSCRIPT_MIN_CHARS,
  normalizeCallTranscript,
  type CloudCallMemoryHostView,
  type CloudCallMemoryLookup,
  type CloudCallMemoryMemberView,
} from "../../../../shared/communityCallMemory";
import { resolveUsableSession, type EnsureSessionFn } from "../../../../shared/ensureUsableSession";
import { Btn, cx } from "./kit";
import { PanelAction, PanelPart } from "./KitPanel";
import "./KitCallMemoryPanel.css";

const POLL_MS = 2_500;
const MAX_POLL_ATTEMPTS = 60;
const TEXT_FILE_RE = /\.(txt|md|vtt|srt|csv)$/i;
const AUDIO_FILE_RE = /\.(mp3|m4a|wav|webm|ogg|mp4|mpeg)$/i;

function isHostView(
  memory: CloudCallMemoryMemberView | CloudCallMemoryHostView | null,
): memory is CloudCallMemoryHostView {
  return Boolean(memory && "transcript_text" in memory);
}

function friendlyError(err: unknown): string {
  const msg = String((err as Error)?.message ?? "");
  if (msg.includes("call_consent_required")) {
    return "Confirm that participants knew this call was recorded and shared with this room.";
  }
  if (msg.includes("call_transcript_too_short")) {
    return `Add a bit more of the call transcript (at least ${CALL_TRANSCRIPT_MIN_CHARS} characters).`;
  }
  if (msg.includes("invalid_replay_url")) {
    return "Replay links must start with https://.";
  }
  if (msg.includes("chief_of_staff_required")) {
    return "Call memory is included on the Chief of Staff plan.";
  }
  if (msg.includes("audio_too_large")) {
    return "Audio files can be up to 8 MB here. For longer calls, upload the transcript file (.vtt, .srt, or .txt).";
  }
  if (msg.includes("unsupported_audio_format")) {
    return "Unsupported audio format. Upload an MP3, M4A, WAV, or WebM audio file, or a text transcript.";
  }
  if (msg.includes("voice_transcribe")) {
    return "Couldn't transcribe that audio file right now. Try pasting or uploading a text transcript instead.";
  }
  return "That didn't save. Try again.";
}

function RecapBullets(props: { label: string; items: string[] }) {
  if (props.items.length === 0) return null;
  return (
    <div className="kit-callmem-block">
      <div className="kit-callmem-sub">{props.label}</div>
      <ul className="kit-callmem-list">
        {props.items.map((item, idx) => (
          <li key={`${props.label}:${idx}`}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

export function KitCallMemoryPanel<SessionT>(props: {
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
  isPodCall: boolean;
  isFuture?: boolean;
  isPolynetRoom?: boolean;
  session: SessionT | null;
  ensureSession: EnsureSessionFn<SessionT>;
  embedded?: boolean;
  onSaved?: () => void;
  onDismissPrompt?: () => void;
}) {
  const [lookup, setLookup] = useState<CloudCallMemoryLookup | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(Boolean(props.embedded));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [replayUrl, setReplayUrl] = useState("");
  const [consentChecked, setConsentChecked] = useState(false);
  const [postEditing, setPostEditing] = useState<string | null>(null);
  const [postBusy, setPostBusy] = useState(false);
  const [postError, setPostError] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | "saving" | "deleting" | "transcribing">(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const load = async (includeHostTranscript: boolean) => {
    const usable = await resolveUsableSession(props.session, props.ensureSession);
    if (!usable) return null;
    return await getCloudEventCallMemory({
      session: usable,
      communityId: props.communityId,
      eventId: props.eventId,
      occurrenceStartsAt: props.occurrenceStartsAt,
      includeHostTranscript,
    });
  };

  useEffect(() => {
    let cancelled = false;
    setLookup(null);
    setLoading(true);
    setEditing(Boolean(props.embedded));
    setConfirmDelete(false);
    setError(null);
    setPostEditing(null);
    setPostError(null);
    setTranscript("");
    setReplayUrl("");
    setConsentChecked(false);

    void (async () => {
      try {
        const result = await load(false);
        if (!cancelled) {
          setLookup(result);
          if (props.embedded && result?.memory) {
            setEditing(false);
          }
        }
      } catch {
        // Event unavailable or unauthenticated: stay silent.
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.communityId, props.eventId, props.occurrenceStartsAt, props.embedded]);

  const editingRef = useRef(editing);
  editingRef.current = editing;
  const loadRef = useRef(load);
  loadRef.current = load;

  const onSavedRef = useRef(props.onSaved);
  onSavedRef.current = props.onSaved;

  // Poll gently while Chief of Staff is turning the transcript into a recap + notes.
  useEffect(() => {
    if (lookup?.memory?.status !== "processing") return;
    let cancelled = false;
    let attempts = 0;
    let timer: number | null = null;

    const scheduleNext = () => {
      if (cancelled || attempts >= MAX_POLL_ATTEMPTS) return;
      timer = window.setTimeout(() => {
        void poll();
      }, POLL_MS);
    };

    const poll = async () => {
      attempts += 1;
      try {
        const next = await loadRef.current(editingRef.current);
        if (cancelled) return;
        if (next) {
          setLookup(next);
          if (next.memory?.status !== "processing") {
            if (next.memory?.status === "ready") onSavedRef.current?.();
            return;
          }
        }
      } catch {
        if (cancelled) return;
      }
      scheduleNext();
    };

    scheduleNext();

    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [lookup?.memory?.status, props.communityId, props.eventId, props.occurrenceStartsAt]);

  const openEditor = async () => {
    setError(null);
    setConfirmDelete(false);
    setEditing(true);
    try {
      const hostLookup = await load(true);
      if (hostLookup) {
        setLookup(hostLookup);
        if (isHostView(hostLookup.memory)) {
          setTranscript(hostLookup.memory.transcript_text);
          setReplayUrl(hostLookup.memory.replay_url ?? "");
          setConsentChecked(hostLookup.memory.consent_confirmed_at > 0);
        }
      }
    } catch {
      // Allow composing fresh if lookup hiccups.
    }
  };

  const handleFilePicked = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError(null);

    const isText = TEXT_FILE_RE.test(file.name) || file.type.startsWith("text/");
    if (isText) {
      try {
        const raw = await file.text();
        const cleaned = normalizeCallTranscript(raw);
        if (!cleaned) {
          setError("That file looks empty.");
          return;
        }
        setTranscript(cleaned);
      } catch {
        setError("Couldn't read that file.");
      }
      return;
    }

    const isAudio = AUDIO_FILE_RE.test(file.name) || file.type.startsWith("audio/");
    if (isAudio) {
      if (file.size > CALL_AUDIO_MAX_BYTES) {
        setError(friendlyError(new Error("audio_too_large")));
        return;
      }
      setBusy("transcribing");
      try {
        const usable = await resolveUsableSession(props.session, props.ensureSession);
        if (!usable) throw new Error("not_signed_in");
        const text = await transcribeCloudCallAudio({ session: usable, file });
        if (!text) {
          setError("No speech was detected in that audio file.");
        } else {
          setTranscript((prev) => (prev.trim() ? `${prev.trim()}\n\n${text}` : text));
        }
      } catch (err) {
        setError(friendlyError(err));
      } finally {
        setBusy(null);
      }
      return;
    }

    setError("Upload a transcript (.txt, .md, .vtt, .srt) or a short audio recording (.mp3, .m4a, .wav, .webm).");
  };

  const handleSave = async () => {
    if (busy) return;
    if (!consentChecked) {
      setError(friendlyError(new Error("call_consent_required")));
      return;
    }
    setBusy("saving");
    setError(null);
    try {
      const usable = await resolveUsableSession(props.session, props.ensureSession);
      if (!usable) throw new Error("not_signed_in");
      const saved = await saveCloudEventCallMemory({
        session: usable,
        communityId: props.communityId,
        eventId: props.eventId,
        occurrenceStartsAt: props.occurrenceStartsAt,
        transcriptText: transcript,
        replayUrl: replayUrl.trim() || null,
        consentConfirmed: true,
      });
      setLookup((prev) => ({
        memory: saved,
        can_manage: prev?.can_manage ?? true,
        chief_of_staff_enabled: prev?.chief_of_staff_enabled ?? true,
      }));
      setEditing(false);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(null);
    }
  };

  const handlePostRecap = async () => {
    if (postBusy || !lookup?.memory) return;
    setPostBusy(true);
    setPostError(null);
    try {
      const usable = await resolveUsableSession(props.session, props.ensureSession);
      if (!usable) throw new Error("not_signed_in");
      const draft = lookup.memory.recap_post_draft_md ?? "";
      const editedText =
        postEditing !== null && postEditing.trim() !== draft.trim() ? postEditing : undefined;
      await postCloudEventCallRecap({
        session: usable,
        communityId: props.communityId,
        eventId: props.eventId,
        occurrenceStartsAt: props.occurrenceStartsAt,
        ...(editedText !== undefined ? { text: editedText } : {}),
      });
      setLookup((prev) =>
        prev?.memory
          ? {
              ...prev,
              memory: {
                ...prev.memory,
                recap_post_status: "posted",
                ...(editedText !== undefined ? { recap_post_draft_md: editedText } : {}),
              },
            }
          : prev,
      );
      setPostEditing(null);
      props.onSaved?.();
    } catch (err) {
      const raw = String((err as Error)?.message ?? "");
      if (raw.includes("everybody")) {
        setPostError("Remove @everybody before posting the recap.");
      } else if (raw.includes("too_long")) {
        setPostError("That's too long to post. Shorten it a bit and try again.");
      } else {
        setPostError("Couldn't post the recap right now. Try again.");
      }
    } finally {
      setPostBusy(false);
    }
  };

  const handleSkipRecap = async () => {
    if (postBusy || !lookup?.memory) return;
    setPostBusy(true);
    setPostError(null);
    try {
      const usable = await resolveUsableSession(props.session, props.ensureSession);
      if (!usable) throw new Error("not_signed_in");
      await skipCloudEventCallRecap({
        session: usable,
        communityId: props.communityId,
        eventId: props.eventId,
        occurrenceStartsAt: props.occurrenceStartsAt,
      });
      setLookup((prev) =>
        prev?.memory
          ? {
              ...prev,
              memory: {
                ...prev.memory,
                recap_post_status: "skipped",
              },
            }
          : prev,
      );
      setPostEditing(null);
      props.onSaved?.();
    } catch {
      setPostError("Couldn't update that right now. Try again.");
    } finally {
      setPostBusy(false);
    }
  };

  const handleDelete = async () => {
    if (busy) return;
    setBusy("deleting");
    setError(null);
    try {
      const usable = await resolveUsableSession(props.session, props.ensureSession);
      if (!usable) throw new Error("not_signed_in");
      await deleteCloudEventCallMemory({
        session: usable,
        communityId: props.communityId,
        eventId: props.eventId,
        occurrenceStartsAt: props.occurrenceStartsAt,
      });
      setLookup((prev) => ({
        memory: null,
        can_manage: prev?.can_manage ?? true,
        chief_of_staff_enabled: prev?.chief_of_staff_enabled ?? true,
      }));
      setTranscript("");
      setReplayUrl("");
      setConsentChecked(false);
      setEditing(false);
      setConfirmDelete(false);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(null);
    }
  };

  if (loading || !lookup) return null;
  const { memory, can_manage: canManage, chief_of_staff_enabled: chiefOfStaffEnabled } = lookup;

  // Regular members see nothing unless a ready recap exists.
  if (!canManage && (!memory || memory.status !== "ready")) return null;
  // Hosts on Free/Guide see nothing unless a recap already exists.
  if (canManage && !chiefOfStaffEnabled && (!memory || memory.status !== "ready")) return null;

  const knowledgeLabel = props.isPodCall ? "pod knowledge" : "community knowledge";
  const roomLabel = memory?.recap_post_channel_name
    ? props.isPodCall
      ? memory.recap_post_channel_name
      : `#${memory.recap_post_channel_name}`
    : props.isPodCall
      ? "this pod"
      : "#general";

  const content = (
    <>
      {editing ? (
        <div className="kit-callmem-form">
          <p className="kit-callmem-hint">
            Paste the transcript or upload a caption/audio file. Chief of Staff writes a clean recap for{" "}
            {props.isPodCall ? "this pod only" : "members"}, saves durable takeaways to {knowledgeLabel}, and drafts a room post for your approval.
            The raw transcript stays host-only.
          </p>

          <div className="kit-callmem-upload-row">
            <input
              ref={fileInputRef}
              type="file"
              accept=".txt,.md,.vtt,.srt,audio/*,.mp3,.m4a,.wav,.webm"
              style={{ display: "none" }}
              onChange={(event) => void handleFilePicked(event)}
            />
            <Btn
              small
              disabled={busy !== null}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={13} aria-hidden="true" />
              {busy === "transcribing" ? "Transcribing audio…" : "Upload transcript or audio"}
            </Btn>
          </div>

          <textarea
            className="kit-callmem-textarea"
            rows={props.embedded ? 5 : 7}
            placeholder="Paste call transcript, Zoom/Meet captions (.vtt / .srt), or notes from the session…"
            aria-label="Call transcript"
            disabled={busy !== null}
            value={transcript}
            onChange={(event) => setTranscript(event.target.value)}
          />

          <input
            type="url"
            className={cx("evnote-input")}
            placeholder="Optional replay link (https://…)"
            aria-label="Replay link"
            disabled={busy !== null}
            value={replayUrl}
            onChange={(event) => setReplayUrl(event.target.value)}
          />

          <label className="kit-callmem-consent">
            <input
              type="checkbox"
              checked={consentChecked}
              disabled={busy !== null}
              onChange={(event) => setConsentChecked(event.target.checked)}
            />
            <span>
              Participants knew this call was recorded and shared with{" "}
              {props.isPodCall ? "this pod" : "this community"}.
            </span>
          </label>

          {error ? (
            <p className={cx("bad")} role="alert" style={{ margin: 0 }}>
              {error}
            </p>
          ) : null}

          {confirmDelete ? (
            <div className={cx("evp-ask")} role="group" aria-label="Delete call memory">
              <span>Delete this call recap and any Guide notes learned only from this call?</span>
              <div className={cx("two")}>
                <button
                  type="button"
                  className={cx("btn sm no")}
                  disabled={busy !== null}
                  onClick={() => void handleDelete()}
                >
                  {busy === "deleting" ? "Deleting…" : "Yes, delete"}
                </button>
                <Btn small disabled={busy !== null} onClick={() => setConfirmDelete(false)}>
                  Keep it
                </Btn>
              </div>
            </div>
          ) : (
            <div className="kit-callmem-actions">
              <Btn go small disabled={busy !== null} onClick={() => void handleSave()}>
                {busy === "saving" ? "Saving…" : "Save call memory"}
              </Btn>
              {props.embedded && props.onDismissPrompt ? (
                <Btn txt small disabled={busy !== null} onClick={props.onDismissPrompt}>
                  Skip this call
                </Btn>
              ) : (
                <Btn txt small disabled={busy !== null} onClick={() => { setEditing(false); setError(null); }}>
                  Cancel
                </Btn>
              )}
              {memory ? (
                <button
                  type="button"
                  className="kit-callmem-del"
                  disabled={busy !== null}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  Delete
                </button>
              ) : null}
            </div>
          )}
        </div>
      ) : memory?.status === "processing" ? (
        <p className={cx("evp-say")}>
          Guide is turning the transcript into a clean recap, {knowledgeLabel} notes, and a room post draft…
        </p>
      ) : memory?.status === "failed" ? (
        <div className="kit-callmem-form">
          <p className={cx("bad")} role="alert" style={{ margin: 0 }}>
            {memory.error_message || "Couldn't build the recap for this call."}
          </p>
          {canManage && chiefOfStaffEnabled ? (
            <div>
              <Btn small onClick={() => void openEditor()}>Try again</Btn>
            </div>
          ) : null}
        </div>
      ) : memory?.status === "ready" ? (
        <div className="kit-callmem-view">
          <p className={cx("evp-say")}>{memory.summary_md}</p>
          <RecapBullets label="Key takeaways" items={memory.takeaways} />
          <RecapBullets label="Decisions" items={memory.decisions} />
          <RecapBullets label="Action items" items={memory.action_items} />
          <RecapBullets label="Open questions" items={memory.open_questions} />
          {memory.replay_url ? (
            <div className="kit-callmem-replay">
              <a
                className={cx("btn")}
                href={memory.replay_url}
                target="_blank"
                rel="noreferrer noopener"
              >
                <ExternalLink size={13} aria-hidden="true" />
                Watch replay
              </a>
            </div>
          ) : null}
          {canManage && memory.learned_note_count > 0 ? (
            <p className="kit-callmem-meta">
              <FileText size={12} aria-hidden="true" />
              {memory.learned_note_count}{" "}
              {memory.learned_note_count === 1 ? "note" : "notes"} saved to {knowledgeLabel}.
            </p>
          ) : null}
          {canManage && chiefOfStaffEnabled && memory.recap_post_status === "waiting" && memory.recap_post_draft_md ? (
            <div className="kit-callmem-postbox">
              <div className="kit-callmem-sub">Ready to share in {roomLabel}</div>
              {postEditing === null ? (
                <p className="kit-callmem-postpreview">{memory.recap_post_draft_md}</p>
              ) : (
                <textarea
                  className="kit-callmem-textarea"
                  aria-label="Call recap post"
                  rows={6}
                  maxLength={CALL_RECAP_POST_EDIT_MAX_CHARS}
                  disabled={postBusy}
                  value={postEditing}
                  onChange={(event) => setPostEditing(event.target.value)}
                />
              )}
              {postError ? (
                <p className={cx("bad")} role="alert" style={{ margin: 0 }}>
                  {postError}
                </p>
              ) : null}
              <div className="kit-callmem-actions">
                <Btn
                  go
                  small
                  disabled={postBusy || (postEditing !== null && !postEditing.trim())}
                  onClick={() => void handlePostRecap()}
                >
                  {postBusy ? "Posting…" : `Post to ${roomLabel}`}
                </Btn>
                {postEditing === null ? (
                  <Btn small disabled={postBusy} onClick={() => setPostEditing(memory.recap_post_draft_md ?? "")}>
                    Edit
                  </Btn>
                ) : (
                  <Btn small disabled={postBusy} onClick={() => { setPostEditing(null); setPostError(null); }}>
                    Cancel
                  </Btn>
                )}
                {postEditing === null ? (
                  <Btn txt small disabled={postBusy} onClick={() => void handleSkipRecap()}>
                    Skip
                  </Btn>
                ) : null}
              </div>
            </div>
          ) : canManage && memory.recap_post_status === "posted" ? (
            <p className="kit-callmem-meta">
              <Check size={12} aria-hidden="true" />
              Posted to {roomLabel} as your guide.
            </p>
          ) : null}
        </div>
      ) : canManage && chiefOfStaffEnabled ? (
        <p className="kit-callmem-hint">
          {props.isFuture
            ? props.isPolynetRoom
              ? "Chief of Staff will automatically write the recap and Knowledge notes once this Polynet Room ends."
              : "Call recap will be available once this call starts. For an earlier date, open Past below."
            : props.isPolynetRoom
              ? "Chief of Staff automatically builds the recap once the Polynet Room finishes — or you can add a transcript manually."
              : "Drop in the transcript or recording after this call so the Guide can remember key decisions and answer questions about it."}
        </p>
      ) : null}
    </>
  );

  if (props.embedded) {
    return content;
  }

  return (
    <PanelPart
      label="Call recap"
      action={
        canManage && chiefOfStaffEnabled && !editing && (!props.isFuture || Boolean(memory)) ? (
          <PanelAction onClick={() => void openEditor()}>
            {memory ? "Edit" : "Add call memory"}
          </PanelAction>
        ) : null
      }
    >
      {content}
    </PanelPart>
  );
}
