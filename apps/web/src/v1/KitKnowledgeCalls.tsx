// Calls in Knowledge. Every Polynet Room call lands here by itself, laid out
// like a course: the first card on the shelf is "<community> calls", it opens
// like a course (the calls listed beside, the one you picked in the middle),
// and a call opens like a lesson: the replay, then Recap / Transcript / Chat.
// Pods keep a short list with the same call view in a dialog.
import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, Lock, Play, Users, Video, X } from "lucide-react";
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
import { Btn, KitApp, cx } from "./kit";
import { PanelPart } from "./KitPanel";
import "./KitKnowledgeCalls.css";

export function formatCallDate(ms: number): string {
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
  if (totalMin < 60) return `${totalMin} min`;
  const hrs = Math.floor(totalMin / 60);
  const rem = totalMin % 60;
  return rem ? `${hrs} h ${rem} min` : `${hrs} h`;
}

export function callClock(atMs: number, startedAtMs: number): string {
  const total = Math.max(0, Math.floor((atMs - startedAtMs) / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

type CallTab = "recap" | "transcript" | "chat";

function callTags(call: CloudCallMemoryMemberView, canManage: boolean): Array<{ key: string; label: string; tone: string }> {
  return [
    ...(call.has_recording ? [{ key: "replay", label: "Replay", tone: "video" }] : []),
    ...(call.summary_md ? [{ key: "recap", label: "Recap", tone: "recap" }] : []),
    ...((call.chat_count ?? 0) > 0 ? [{ key: "chat", label: `Chat ${call.chat_count}`, tone: "" }] : []),
    ...(canManage && call.visibility === "hosts_only" ? [{ key: "private", label: "Private", tone: "private" }] : []),
  ];
}

// The community's (or a pod's) calls, live.
export function useCallLibrary(session: unknown, communityId: string | null, podChannelId?: string | null) {
  const [library, setLibrary] = useState<CloudCommunityCallLibrary | null>(null);
  const reload = useCallback(async () => {
    if (!session || !communityId) return;
    try {
      setLibrary(await listCloudCommunityCallLibrary({ session, communityId, podChannelId: podChannelId ?? null }));
    } catch {
      setLibrary(null);
    }
  }, [session, communityId, podChannelId]);
  useEffect(() => {
    setLibrary(null);
    void reload();
  }, [reload]);
  const subject = session ? resolveAuthSubject(session as AuthSessionLike) : null;
  useLiveAnswer<CloudCommunityCallLibrary>(
    session,
    "communityCallMemory:listCommunityCallLibrary",
    subject && communityId
      ? { authSubject: subject, communityId, ...(podChannelId ? { podChannelId } : {}) }
      : null,
    (next) => setLibrary(next),
  );
  return { library, reload };
}

// One call, opened like a lesson.
export function CallLessonView(props: {
  call: CloudCallMemoryMemberView;
  session: unknown;
  communityId: string;
  canManage: boolean;
  podChannelId?: string | null;
  onChanged?: () => void;
}) {
  const { call } = props;
  const [playbackUrl, setPlaybackUrl] = useState<string | null>(null);
  const [playbackLoading, setPlaybackLoading] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [record, setRecord] = useState<CloudCallRecord | null>(null);
  const [tab, setTab] = useState<CallTab>("recap");
  const [visBusy, setVisBusy] = useState(false);
  const [visError, setVisError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    setPlaybackUrl(null);
    setPlaybackError(null);
    setTab("recap");
    if (!call.has_recording || !props.session) {
      setPlaybackLoading(false);
      return;
    }
    let cancelled = false;
    setPlaybackLoading(true);
    void getCloudCallRecordingPlaybackUrl({ session: props.session, communityId: props.communityId, callMemoryId: call.id })
      .then((res) => { if (!cancelled) setPlaybackUrl(res.playback_url); })
      .catch(() => { if (!cancelled) setPlaybackError("Couldn't load the replay right now."); })
      .finally(() => { if (!cancelled) setPlaybackLoading(false); });
    return () => {
      cancelled = true;
    };
  }, [call.id, call.has_recording, props.session, props.communityId]);

  // What was said and typed, and who came.
  useEffect(() => {
    setRecord(null);
    if (!props.session) return;
    let cancelled = false;
    void getCloudCallRecord({ session: props.session, communityId: props.communityId, callMemoryId: call.id })
      .then((next) => { if (!cancelled) setRecord(next); })
      .catch(() => { if (!cancelled) setRecord(null); });
    return () => {
      cancelled = true;
    };
  }, [call.id, call.chat_count, call.summary_md, props.session, props.communityId]);

  const tabs: Array<{ id: CallTab; label: string }> = [
    ...(call.summary_md ? [{ id: "recap" as const, label: "Recap" }] : []),
    ...(record?.transcript_text ? [{ id: "transcript" as const, label: "Transcript" }] : []),
    ...(record && record.chat.length ? [{ id: "chat" as const, label: `Chat · ${record.chat.length}` }] : []),
  ];
  const activeTab: CallTab | null = tabs.some((item) => item.id === tab) ? tab : tabs[0]?.id ?? null;

  // A chat line's time jumps the replay to that moment (the recording starts with the call).
  const seekTo = (atMs: number) => {
    const video = videoRef.current;
    if (!video || !record) return;
    video.currentTime = Math.max(0, (atMs - record.started_at) / 1000);
    void video.play().catch(() => {});
  };

  const setVisibility = async (next: CallMemoryVisibility) => {
    if (!props.session || visBusy || call.visibility === next) return;
    setVisBusy(true);
    setVisError(null);
    try {
      await setCloudCallMemoryVisibility({ session: props.session, communityId: props.communityId, callMemoryId: call.id, visibility: next });
      props.onChanged?.();
    } catch {
      setVisError("Couldn't change who can see it. Try again.");
    } finally {
      setVisBusy(false);
    }
  };

  const outcomes: Array<{ label: string; items: string[] }> = [
    { label: "Decisions", items: call.decisions },
    { label: "Action items", items: call.action_items },
    { label: "Key takeaways", items: call.takeaways },
    { label: "Open questions", items: call.open_questions },
  ].filter((part) => part.items.length > 0);

  const facts = [
    formatCallDate(call.occurrence_starts_at),
    formatDuration(call.recording_duration_seconds),
    record && record.attendees.length ? `${record.attendees.length} ${record.attendees.length === 1 ? "person" : "people"}` : null,
    props.canManage && call.visibility === "hosts_only" ? "Private" : null,
  ].filter(Boolean);

  return (
    <article className="kit-kcall">
      {call.has_recording ? (
        <div className="kit-kcall-video">
          {playbackUrl ? (
            <video ref={videoRef} controls playsInline preload="metadata" src={playbackUrl} />
          ) : (
            <span className="kit-kcall-videomsg">{playbackLoading ? "Loading the replay…" : playbackError ?? ""}</span>
          )}
        </div>
      ) : call.replay_url ? (
        <a className={cx("btn")} href={call.replay_url} target="_blank" rel="noreferrer noopener">
          <ExternalLink size={13} aria-hidden="true" />
          Watch the replay
        </a>
      ) : null}

      <div className="kit-kcall-head">
        <span className={cx("lab")}>{facts.join(" · ")}</span>
        <h2>{call.title}</h2>
      </div>

      {tabs.length ? (
        <>
          <div className="kit-kcall-tabs" role="tablist" aria-label="What was said">
            {tabs.map((item) => (
              <button key={item.id} type="button" role="tab" aria-selected={activeTab === item.id} className={activeTab === item.id ? "on" : undefined} onClick={() => setTab(item.id)}>
                {item.label}
              </button>
            ))}
          </div>
          <div role="tabpanel" className="kit-kcall-panel">
            {activeTab === "recap" ? (
              <>
                <p className="kit-kcall-recap">{call.summary_md}</p>
                {outcomes.length ? (
                  <div className="kit-kcall-outcomes">
                    {outcomes.map((part) => (
                      <section key={part.label}>
                        <span className={cx("lab")}>{part.label}</span>
                        <ul>
                          {part.items.map((item, idx) => <li key={`${part.label}:${idx}`}>{item}</li>)}
                        </ul>
                      </section>
                    ))}
                  </div>
                ) : null}
              </>
            ) : activeTab === "transcript" && record ? (
              <div className="kit-kcall-transcript">{record.transcript_text}</div>
            ) : activeTab === "chat" && record ? (
              <ul className="kit-kcall-chat">
                {record.chat.map((message, idx) => (
                  <li key={`${message.at_ms}:${idx}`}>
                    {playbackUrl ? (
                      <button type="button" className="kit-kcall-at" aria-label={`Play from ${callClock(message.at_ms, record.started_at)}`} onClick={() => seekTo(message.at_ms)}>
                        {callClock(message.at_ms, record.started_at)}
                      </button>
                    ) : (
                      <span className="kit-kcall-at">{callClock(message.at_ms, record.started_at)}</span>
                    )}
                    <span><b>{message.name}</b> {message.text}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </>
      ) : (
        <p className="kit-kcall-quiet">The replay is all there is for this call. Chief of Staff also writes the recap and keeps the transcript.</p>
      )}

      <footer className="kit-kcall-foot">
        {record && record.attendees.length ? (
          <span><span className={cx("lab")}>Who came</span> {record.attendees.join(", ")}</span>
        ) : <span />}
        {props.canManage ? (
          <span className="kit-kcall-vis">
            <span className={cx("lab")}>Who can see it</span>
            <Btn small go={call.visibility !== "hosts_only"} disabled={visBusy} onClick={() => void setVisibility("members")}>
              <Users size={12} aria-hidden="true" />
              {props.podChannelId ? "Pod members" : "Members"}
            </Btn>
            <Btn small go={call.visibility === "hosts_only"} disabled={visBusy} onClick={() => void setVisibility("hosts_only")}>
              <Lock size={12} aria-hidden="true" />
              Private
            </Btn>
          </span>
        ) : null}
        {visError ? <p className={cx("bad")} role="alert">{visError}</p> : null}
      </footer>
    </article>
  );
}

// The first card on the courses shelf: "<community> calls".
// Matches a Course card's 16:9 cover frame, title, and footer meta, using a
// quiet gray camera cover so it sits on the exact same rhythm as courses.
export function KitCallsShelfCard(props: { communityName: string; calls: CloudCallMemoryMemberView[]; onOpen: () => void }) {
  const newest = props.calls.reduce((max, call) => Math.max(max, call.occurrence_starts_at), 0);
  const countLabel = `${props.calls.length} ${props.calls.length === 1 ? "call" : "calls"}`;
  return (
    <button type="button" className={`${cx("kcourse")} kit-kcalls-shelfcard`} onClick={props.onOpen}>
      <span className={`${cx("kcover")} kit-kcalls-cover`} aria-hidden="true">
        <Video size={42} strokeWidth={1.5} />
      </span>
      <b><span>{props.communityName} calls</span></b>
      <span className={cx("kmeta")}>
        <span>{newest ? `Newest ${formatCallDate(newest)}` : "No calls yet"}</span>
        <span className={cx("right")}>{props.calls.length ? countLabel : "Auto-saved"}</span>
      </span>
    </button>
  );
}

// The calls, opened like a course: the list beside, the picked call in the middle.
export function KitCallsModule(props: {
  session: unknown;
  communityId: string;
  communityName: string;
  canManage: boolean;
  wide: boolean;
}) {
  const { library, reload } = useCallLibrary(props.session, props.communityId);
  const canManage = Boolean(library?.can_manage && props.canManage);
  const calls = (library?.calls ?? []).filter((call) => canManage || call.visibility !== "hosts_only");
  const [pickedId, setPickedId] = useState<string | null>(null);
  const picked = calls.find((call) => call.id === pickedId) ?? calls[0] ?? null;

  const list = (
    <div className={cx("klrows")}>
      {calls.map((call) => (
        <button key={call.id} type="button" className={cx("kl", picked?.id === call.id && "on")} aria-current={picked?.id === call.id ? "true" : undefined} onClick={() => setPickedId(call.id)}>
          <span className={cx("kdot", picked?.id === call.id ? "now" : "")}>{call.has_recording ? <Play size={9} aria-hidden="true" /> : null}</span>
          <span className="kit-kcalls-row">
            <span className={cx("kl-t")}>{call.title}</span>
            <span className="kit-kcalls-rowsub">
              {[formatCallDate(call.occurrence_starts_at), formatDuration(call.recording_duration_seconds)].filter(Boolean).join(" · ")}
              {canManage && call.visibility === "hosts_only" ? <Lock size={10} aria-label="Private" /> : null}
            </span>
          </span>
        </button>
      ))}
    </div>
  );
  const top = (
    <div className={cx("klist-top")}>
      <span className="kit-kcalls-card-icon" aria-hidden="true"><Video size={17} strokeWidth={1.8} /></span>
      <span>
        <b>{props.communityName} calls</b>
        <em>{library ? `${calls.length} ${calls.length === 1 ? "call" : "calls"}` : " "}</em>
      </span>
    </div>
  );

  return (
    <KitApp view="know" host={props.canManage} part="flow">
      <div className={cx("page")} style={{ padding: 0, overflow: "visible" }}>
        {library && calls.length === 0 ? (
          <div className="kit-kcalls-empty">
            <span className="kit-kcalls-card-icon" aria-hidden="true"><Video size={17} strokeWidth={1.8} /></span>
            <b>No calls yet</b>
            <p>Hold a call in a Polynet Room and it lands here by itself: the replay and the chat, and on Chief of Staff the recap and transcript too.</p>
          </div>
        ) : (
          <div className={cx("kcols", props.wide && "two")}>
            {props.wide ? <aside className={cx("klist")} aria-label="Calls">{top}{list}</aside> : null}
            <div className={cx("kmainc")}>
              {!props.wide && calls.length > 1 ? (
                <details className={cx("kfold")}>
                  <summary>Calls<em>{calls.length}</em></summary>
                  {list}
                </details>
              ) : null}
              {picked && props.session ? (
                <CallLessonView key={picked.id} call={picked} session={props.session} communityId={props.communityId} canManage={canManage} onChanged={() => void reload()} />
              ) : null}
            </div>
          </div>
        )}
      </div>
    </KitApp>
  );
}

// A pod's calls: a short list in its panel, a call opens in a dialog.
export function KitKnowledgeCalls(props: {
  session: unknown;
  communityId: string | null;
  podChannelId?: string | null;
  compact?: boolean;
  asMember?: boolean;
}) {
  const { library, reload } = useCallLibrary(props.session, props.communityId, props.podChannelId);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const canManage = Boolean(library?.can_manage && !props.asMember);
  const calls = (library?.calls ?? []).filter((call) => !props.asMember || call.visibility !== "hosts_only");
  const selected = calls.find((call) => call.id === selectedId) ?? null;

  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setSelectedId(null); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selected]);

  if (!library || calls.length === 0 || !props.communityId) return null;

  return (
    <>
      <PanelPart label="Pod calls" fact={String(calls.length)}>
        <div className="kit-kcalls-list">
          {calls.map((call) => (
            <button key={call.id} type="button" className="kit-kcalls-podrow" onClick={() => setSelectedId(call.id)}>
              <span className="kit-kcalls-podrow-title">{call.title}</span>
              <span className="kit-kcalls-podrow-tags">
                {callTags(call, canManage).map((tag) => (
                  <span key={tag.key} className={`kit-kcalls-badge ${tag.tone}`}>{tag.label}</span>
                ))}
                <span className="kit-kcalls-rowsub">{formatCallDate(call.occurrence_starts_at)}</span>
              </span>
            </button>
          ))}
        </div>
      </PanelPart>
      {selected ? (
        <div className="kit-kcalls-modal-backdrop" role="dialog" aria-modal="true" aria-label={selected.title} onClick={(event) => { if (event.target === event.currentTarget) setSelectedId(null); }}>
          <div className="kit-kcalls-modal">
            <div className="kit-kcalls-modal-close">
              <button type="button" className="kit-kcalls-x" aria-label="Close" onClick={() => setSelectedId(null)}><X size={15} aria-hidden="true" /></button>
            </div>
            <CallLessonView call={selected} session={props.session} communityId={props.communityId} canManage={canManage} podChannelId={props.podChannelId} onChanged={() => void reload()} />
          </div>
        </div>
      ) : null}
    </>
  );
}
