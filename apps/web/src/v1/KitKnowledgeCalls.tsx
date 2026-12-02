import { useCallback, useEffect, useState } from "react";
import { ChevronRight, ExternalLink, Lock, Play, Users, X } from "lucide-react";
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

function CallSectionList(props: { label: string; items: string[] }) {
  if (props.items.length === 0) return null;
  return (
    <div className="kit-kcalls-block">
      <div className="kit-kcalls-block-label">{props.label}</div>
      <ul className="kit-kcalls-list-ul">
        {props.items.map((item, idx) => (
          <li key={`${props.label}:${idx}`}>{item}</li>
        ))}
      </ul>
    </div>
  );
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

  // The chat typed during the call, kept with it.
  useEffect(() => {
    setRecord(null);
    if (!selected || !(selected.chat_count ?? 0) || !props.session || !props.communityId) return;
    let cancelled = false;
    void getCloudCallRecord({ session: props.session, communityId: props.communityId, callMemoryId: selected.id })
      .then((next) => { if (!cancelled) setRecord(next); })
      .catch(() => { if (!cancelled) setRecord(null); });
    return () => {
      cancelled = true;
    };
  }, [selected?.id, selected?.chat_count, props.session, props.communityId]);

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

  if (visibleCalls.length === 0) return null;

  const listMarkup = (
    <div className="kit-kcalls-list">
      {visibleCalls.map((call) => {
        const dur = formatDuration(call.recording_duration_seconds);
        const isPrivate = call.visibility === "hosts_only";
        return (
          <button
            key={call.id}
            type="button"
            className={`kit-kcalls-row${props.compact ? " compact" : ""}`}
            onClick={() => setSelectedId(call.id)}
          >
            <div className="kit-kcalls-row-body">
              <div className="kit-kcalls-row-top">
                <span className="kit-kcalls-row-title">{call.title}</span>
                {call.has_recording ? (
                  <span className="kit-kcalls-badge video">
                    <Play size={10} aria-hidden="true" />
                    {dur ?? "Replay"}
                  </span>
                ) : null}
                {canManage && isPrivate ? (
                  <span className="kit-kcalls-badge private">
                    <Lock size={10} aria-hidden="true" />
                    Private
                  </span>
                ) : null}
              </div>
              <div className="kit-kcalls-row-meta">
                <span>{formatCallDate(call.occurrence_starts_at)}</span>
                {call.takeaways.length > 0 ? (
                  <span>{call.takeaways.length} takeaways</span>
                ) : null}
              </div>
              {!props.compact && call.summary_md ? (
                <div className="kit-kcalls-row-summary">{call.summary_md}</div>
              ) : null}
            </div>
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );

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
                selected.visibility === "hosts_only"
                  ? "Private (hosts only)"
                  : props.podChannelId
                    ? "Visible to pod members"
                    : "Visible to members",
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
          <Btn small txt aria-label="Close" onClick={() => setSelectedId(null)}>
            <X size={15} aria-hidden="true" />
          </Btn>
        </div>

        {canManage ? (
          <div className="kit-kcalls-vis-bar">
            <span>Who can see this call recording &amp; recap</span>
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
                Private (hosts only)
              </Btn>
            </div>
            {visError ? (
              <p className={cx("bad")} role="alert" style={{ margin: 0, width: "100%" }}>
                {visError}
              </p>
            ) : null}
          </div>
        ) : null}

        {selected.has_recording ? (
          <div className="kit-kcalls-video-wrap">
            {playbackLoading ? (
              <div className="kit-kcalls-video-msg">Loading recording…</div>
            ) : playbackError ? (
              <div className="kit-kcalls-video-msg">{playbackError}</div>
            ) : playbackUrl ? (
              <video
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
            <a
              className={cx("btn")}
              href={selected.replay_url}
              target="_blank"
              rel="noreferrer noopener"
            >
              <ExternalLink size={13} aria-hidden="true" />
              Watch replay
            </a>
          </div>
        ) : null}

        {selected.summary_md ? (
          <div className="kit-kcalls-block">
            <div className="kit-kcalls-block-label">Recap</div>
            <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55 }}>{selected.summary_md}</p>
          </div>
        ) : null}

        <CallSectionList label="Key takeaways" items={selected.takeaways} />
        <CallSectionList label="Decisions" items={selected.decisions} />
        <CallSectionList label="Action items" items={selected.action_items} />
        <CallSectionList label="Open questions" items={selected.open_questions} />

        {record && record.chat.length ? (
          <div className="kit-kcalls-block">
            <div className="kit-kcalls-block-label">Chat · {record.chat.length}</div>
            <ul className="kit-kcalls-chat">
              {record.chat.map((message, idx) => (
                <li key={`${message.at_ms}:${idx}`}>
                  <span className="kit-kcalls-chat-at">{callClock(message.at_ms, record.started_at)}</span>
                  <span><b>{message.name}</b> {message.text}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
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
    <section className="kit-kcalls-section" aria-label="Call recordings and recaps">
      <div className={cx("khead")}>
        <span className={cx("lab")}>Calls</span>
        <span className={cx("lab")} style={{ marginLeft: 10, fontWeight: 400 }}>
          Recordings and recaps saved automatically from community calls.
        </span>
      </div>
      {listMarkup}
      {modalMarkup}
    </section>
  );
}
