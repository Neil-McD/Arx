import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, Lock, Play, Users, X } from "lucide-react";
import { resolveAuthSubject, type AuthSessionLike } from "../../../../shared/authSession";
import {
  listCloudCommunityCallLibrary,
  setCloudCallMemoryVisibility,
} from "../../../../shared/cloudCommunityCallMemoryGateway";
import { getCloudCallRecord, getCloudCallRecordingPlaybackUrl } from "../../../../shared/cloudCommunityCallRoomsGateway";
import type {
  CallMemoryVisibility,
  CloudCallMemoryMemberView,
  CloudCallRecord,
  CloudCommunityCallLibrary,
} from "../../../../shared/communityCallMemory";
import { useLiveAnswer } from "../../../../shared/liveQuery";
import { Btn, cx } from "./kit";
import { PanelPart } from "./KitPanel";
import "./KitKnowledgeCalls.css";

function formatCallDate(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return new Date(ms).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: new Date(ms).getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  });
}

function formatDuration(seconds: number | null | undefined): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  const totalMin = Math.max(1, Math.round(seconds / 60));
  if (totalMin < 60) return `${totalMin}m`;
  const hrs = Math.floor(totalMin / 60);
  const rem = totalMin % 60;
  return rem ? `${hrs}h ${rem}m` : `${hrs}h`;
}

export function callClock(atMs: number, startedAtMs: number): string {
  const total = Math.max(0, Math.floor((atMs - startedAtMs) / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

type CallTab = "recap" | "transcript" | "chat";

function callTags(call: CloudCallMemoryMemberView, canManage: boolean): Array<{ key: string; label: string; tone: string }> {
  return [
    ...(call.has_recording ? [{ key: "replay", label: formatDuration(call.recording_duration_seconds) ?? "Replay", tone: "video" }] : []),
    ...(call.summary_md ? [{ key: "recap", label: "Recap", tone: "recap" }] : []),
    ...((call.chat_count ?? 0) > 0 ? [{ key: "chat", label: `Chat ${call.chat_count}`, tone: "" }] : []),
    ...(canManage && call.visibility === "hosts_only" ? [{ key: "private", label: "Private", tone: "private" }] : []),
  ];
}

export function KitKnowledgeCalls(props: {
  session: unknown;
  communityId: string | null;
  podChannelId?: string | null;
  compact?: boolean;
  asMember?: boolean;
}) {
  const [library, setLibrary] = useState<CloudCommunityCallLibrary | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [playbackUrl, setPlaybackUrl] = useState<string | null>(null);
  const [record, setRecord] = useState<CloudCallRecord | null>(null);
  const [tab, setTab] = useState<CallTab>("recap");
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playbackLoading, setPlaybackLoading] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [visBusy, setVisBusy] = useState(false);
  const [visError, setVisError] = useState<string | null>(null);

  const loadLibrary = useCallback(async () => {
    if (!props.session || !props.communityId) return;
    try {
      const next = await listCloudCommunityCallLibrary({
        session: props.session,
        communityId: props.communityId,
        podChannelId: props.podChannelId ?? null,
      });
      setLibrary(next);
    } catch {
      setLibrary(null);
    }
  }, [props.session, props.communityId, props.podChannelId]);

  useEffect(() => {
    setLibrary(null);
    setSelectedId(null);
    void loadLibrary();
  }, [loadLibrary]);

  const subject = props.session ? resolveAuthSubject(props.session as AuthSessionLike) : null;
  useLiveAnswer<CloudCommunityCallLibrary>(
    props.session,
    "communityCallMemory:listCommunityCallLibrary",
    subject && props.communityId
      ? {
          authSubject: subject,
          communityId: props.communityId,
          ...(props.podChannelId ? { podChannelId: props.podChannelId } : {}),
        }
      : null,
    (next) => setLibrary(next),
  );

  const calls = library?.calls ?? [];
  const canManage = Boolean(library?.can_manage && !props.asMember);
  const visibleCalls = props.asMember
    ? calls.filter((call) => call.visibility !== "hosts_only")
    : calls;
  const selected = visibleCalls.find((call) => call.id === selectedId) ?? null;

  useEffect(() => {
    setPlaybackUrl(null);
    setPlaybackError(null);
    setVisError(null);
    if (!selected || !selected.has_recording || !props.session || !props.communityId) {
      setPlaybackLoading(false);
      return;
    }
    let cancelled = false;
    setPlaybackLoading(true);
    void (async () => {
      try {
        const res = await getCloudCallRecordingPlaybackUrl({
          session: props.session,
          communityId: props.communityId!,
          callMemoryId: selected.id,
        });
        if (!cancelled) setPlaybackUrl(res.playback_url);
      } catch {
        if (!cancelled) setPlaybackError("Couldn't load the recording right now.");
      } finally {
        if (!cancelled) setPlaybackLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selected?.id, selected?.has_recording, props.session, props.communityId]);

  // What was said and typed in the call, and who came.
  useEffect(() => {
    setRecord(null);
    if (!selected || !props.session || !props.communityId) return;
    let cancelled = false;
    void getCloudCallRecord({ session: props.session, communityId: props.communityId, callMemoryId: selected.id })
      .then((next) => { if (!cancelled) setRecord(next); })
      .catch(() => { if (!cancelled) setRecord(null); });
    return () => {
      cancelled = true;
    };
  }, [selected?.id, props.session, props.communityId]);

  const tabs: Array<{ id: CallTab; label: string }> = selected
    ? [
        ...(selected.summary_md ? [{ id: "recap" as const, label: "Recap" }] : []),
        ...(record?.transcript_text ? [{ id: "transcript" as const, label: "Transcript" }] : []),
        ...(record && record.chat.length ? [{ id: "chat" as const, label: `Chat · ${record.chat.length}` }] : []),
      ]
    : [];
  const activeTab: CallTab | null = tabs.some((item) => item.id === tab) ? tab : tabs[0]?.id ?? null;
  useEffect(() => {
    setTab("recap");
  }, [selected?.id]);

  // A chat line's time jumps the replay to that moment (the recording starts with the call).
  const seekTo = (atMs: number) => {
    const video = videoRef.current;
    if (!video || !record) return;
    video.currentTime = Math.max(0, (atMs - record.started_at) / 1000);
    void video.play().catch(() => {});
  };

  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelectedId(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selected]);

  const updateVisibility = async (call: CloudCallMemoryMemberView, nextVis: CallMemoryVisibility) => {
    if (!props.session || !props.communityId || visBusy || call.visibility === nextVis) return;
    setVisBusy(true);
    setVisError(null);
    try {
      await setCloudCallMemoryVisibility({
        session: props.session,
        communityId: props.communityId,
        callMemoryId: call.id,
        visibility: nextVis,
      });
      await loadLibrary();
    } catch {
      setVisError("Couldn't update visibility. Try again.");
    } finally {
      setVisBusy(false);
    }
  };

  if (!library) return null;
  // Hosts see the Calls area before the first call, so they know where calls go.
  if (visibleCalls.length === 0 && (props.compact || !canManage)) return null;

  const listMarkup = visibleCalls.length ? (
    <div className="kit-kcalls-list">
      {visibleCalls.map((call) => (
        <button
          key={call.id}
          type="button"
          className={`kit-kcalls-row${props.compact ? " compact" : ""}`}
          onClick={() => setSelectedId(call.id)}
        >
          {props.compact ? null : (
            <span className="kit-kcalls-thumb" aria-hidden="true">
              <Play size={13} />
            </span>
          )}
          <span className="kit-kcalls-row-body">
            <span className="kit-kcalls-row-title">{call.title}</span>
            {!props.compact && call.summary_md ? (
              <span className="kit-kcalls-row-summary">{call.summary_md}</span>
            ) : null}
          </span>
          <span className="kit-kcalls-tags">
            {callTags(call, canManage).map((tag) => (
              <span key={tag.key} className={`kit-kcalls-badge ${tag.tone}`}>
                {tag.key === "private" ? <Lock size={10} aria-hidden="true" /> : null}
                {tag.label}
              </span>
            ))}
          </span>
          <span className="kit-kcalls-row-when">{formatCallDate(call.occurrence_starts_at)}</span>
        </button>
      ))}
    </div>
  ) : (
    <p className="kit-kcalls-empty">
      Hold a call in a Polynet Room and it lands here by itself: the replay and the chat, and on Chief of
      Staff the recap and transcript too.
    </p>
  );

  const sideList = (label: string, items: string[]) =>
    items.length ? (
      <div className="kit-kcalls-block">
        <div className="kit-kcalls-block-label">{label}</div>
        <ul className="kit-kcalls-list-ul">
          {items.map((item, idx) => (
            <li key={`${label}:${idx}`}>{item}</li>
          ))}
        </ul>
      </div>
    ) : null;

  const modalMarkup = selected ? (
    <div
      className="kit-kcalls-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={selected.title}
      onClick={(event) => {
        if (event.target === event.currentTarget) setSelectedId(null);
      }}
    >
      <div className="kit-kcalls-modal">
        <div className="kit-kcalls-modal-head">
          <div>
            <h2>{selected.title}</h2>
            <p className="kit-kcalls-modal-sub">
              {[
                formatCallDate(selected.occurrence_starts_at),
                formatDuration(selected.recording_duration_seconds),
                record && record.attendees.length
                  ? `${record.attendees.length} ${record.attendees.length === 1 ? "person" : "people"}`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
          <Btn small txt aria-label="Close" onClick={() => setSelectedId(null)}>
            <X size={15} aria-hidden="true" />
          </Btn>
        </div>

        <div className="kit-kcalls-modal-body">
          <div className="kit-kcalls-modal-main">
            {selected.has_recording ? (
              <div className="kit-kcalls-video-wrap">
                {playbackLoading ? (
                  <div className="kit-kcalls-video-msg">Loading recording…</div>
                ) : playbackError ? (
                  <div className="kit-kcalls-video-msg">{playbackError}</div>
                ) : playbackUrl ? (
                  <video
                    ref={videoRef}
                    className="kit-kcalls-video"
                    controls
                    playsInline
                    preload="metadata"
                    src={playbackUrl}
                  />
                ) : null}
              </div>
            ) : selected.replay_url ? (
              <div>
                <a className={cx("btn")} href={selected.replay_url} target="_blank" rel="noreferrer noopener">
                  <ExternalLink size={13} aria-hidden="true" />
                  Watch replay
                </a>
              </div>
            ) : null}

            {tabs.length ? (
              <>
                <div className="kit-kcalls-tabs" role="tablist" aria-label="What was said">
                  {tabs.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={activeTab === item.id}
                      className={activeTab === item.id ? "on" : undefined}
                      onClick={() => setTab(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <div role="tabpanel" className="kit-kcalls-tabpanel">
                  {activeTab === "recap" ? (
                    <p className="kit-kcalls-recap">{selected.summary_md}</p>
                  ) : activeTab === "transcript" && record ? (
                    <div className="kit-kcalls-transcript">{record.transcript_text}</div>
                  ) : activeTab === "chat" && record ? (
                    <ul className="kit-kcalls-chat">
                      {record.chat.map((message, idx) => (
                        <li key={`${message.at_ms}:${idx}`}>
                          {selected.has_recording && playbackUrl ? (
                            <button
                              type="button"
                              className="kit-kcalls-chat-at"
                              aria-label={`Play from ${callClock(message.at_ms, record.started_at)}`}
                              onClick={() => seekTo(message.at_ms)}
                            >
                              {callClock(message.at_ms, record.started_at)}
                            </button>
                          ) : (
                            <span className="kit-kcalls-chat-at">{callClock(message.at_ms, record.started_at)}</span>
                          )}
                          <span>
                            <b>{message.name}</b> {message.text}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </>
            ) : null}
          </div>

          <aside className="kit-kcalls-modal-side">
            {sideList("Decisions", selected.decisions)}
            {sideList("Action items", selected.action_items)}
            {sideList("Key takeaways", selected.takeaways)}
            {sideList("Open questions", selected.open_questions)}
            {record && record.attendees.length ? (
              <div className="kit-kcalls-block">
                <div className="kit-kcalls-block-label">Who came</div>
                <p className="kit-kcalls-people">{record.attendees.join(", ")}</p>
              </div>
            ) : null}
            {canManage ? (
              <div className="kit-kcalls-block">
                <div className="kit-kcalls-block-label">Who can see this call</div>
                <div className="kit-kcalls-vis-btns">
                  <Btn
                    small
                    go={selected.visibility !== "hosts_only"}
                    disabled={visBusy}
                    onClick={() => void updateVisibility(selected, "members")}
                  >
                    <Users size={12} aria-hidden="true" />
                    {props.podChannelId ? "Pod members" : "Members"}
                  </Btn>
                  <Btn
                    small
                    go={selected.visibility === "hosts_only"}
                    disabled={visBusy}
                    onClick={() => void updateVisibility(selected, "hosts_only")}
                  >
                    <Lock size={12} aria-hidden="true" />
                    Private
                  </Btn>
                </div>
                {visError ? (
                  <p className={cx("bad")} role="alert" style={{ margin: 0 }}>
                    {visError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </aside>
        </div>
      </div>
    </div>
  ) : null;

  if (props.compact) {
    return (
      <>
        <PanelPart label="Pod calls" fact={String(visibleCalls.length)}>
          {listMarkup}
        </PanelPart>
        {modalMarkup}
      </>
    );
  }

  return (
    <section className="kit-kcalls-section" id="knowledge-calls" aria-label="Calls">
      <div className={cx("khead")}>
        <span className={cx("lab")}>Calls</span>
        <span className="kit-kcalls-fills">Fills itself</span>
        <span className={cx("lab")} style={{ marginLeft: 10, fontWeight: 400 }}>
          Every Polynet Room call, saved here after it ends.
        </span>
      </div>
      {listMarkup}
      {modalMarkup}
    </section>
  );
}
