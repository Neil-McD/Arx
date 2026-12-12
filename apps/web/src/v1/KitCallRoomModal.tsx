// The Polynet Room: our own call screen on top of Cloudflare RealtimeKit,
// laid out the way Google Meet does it. RealtimeKit's maintained parts draw
// the hard pieces (camera preview, participant video, device pickers, remote
// audio, dialogs); Polynet draws the rest: a lobby before you join, a stage
// that rearranges as people join and leave, one bottom bar, a panel that
// stays closed until you open it, and an after screen that says what is kept.
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import RealtimeKitClient from "@cloudflare/realtimekit";
import {
  RtkAudioVisualizer,
  RtkDialogManager,
  RtkNameTag,
  RtkNotifications,
  RtkParticipantTile,
  RtkParticipantsAudio,
  RtkScreenshareView,
  RtkUiProvider,
  provideRtkDesignSystem,
} from "@cloudflare/realtimekit-react-ui";
import { ChevronDown, Lock, MessageSquare, Mic, MicOff, MonitorUp, PhoneOff, Users, Video, VideoOff, Volume2, X } from "lucide-react";
import { listCloudCommunityCallLibrary } from "../../../../shared/cloudCommunityCallMemoryGateway";
import {
  getCloudEventCallRoomStatus,
  joinCloudEventCallRoom,
} from "../../../../shared/cloudCommunityCallRoomsGateway";
import type { CloudCallMemoryMemberView } from "../../../../shared/communityCallMemory";
import { resolveUsableSession, type EnsureSessionFn } from "../../../../shared/ensureUsableSession";
import type { CloudJoinEventCallRoomResult } from "../../../../shared/polynetCallRoom";
import { goToKnowledgeCalls } from "../../../../shared/routeDetails";
import { fitTiles } from "./callRoomLayout";
import "./KitCallRoomModal.css";

type Meeting = Awaited<ReturnType<typeof RealtimeKitClient.init>>;
type Peer = any;
type ChatLine = { id: string; name: string; text: string; at: number; mine: boolean };
type Panel = "chat" | "notes" | "people";

function friendlyJoinError(err: unknown): { title: string; body: string } {
  const msg = String((err as Error)?.message ?? "");
  if (msg.includes("call_room_too_early")) {
    return { title: "Not open yet", body: "The room opens 15 minutes before the call starts. Hosts can open it any time." };
  }
  if (msg.includes("call_room_ended")) return { title: "This call has ended", body: "Its replay and chat are in Knowledge → Calls." };
  if (msg.includes("call_room_plan_required")) {
    return { title: "Rooms need a paid plan", body: "Polynet Rooms come with the Guide and Chief of Staff plans." };
  }
  if (msg.includes("call_room_room_full")) return { title: "The room is full", body: "This call has reached the most people the community's plan allows." };
  if (msg.includes("call_room_monthly_limit_reached")) {
    return { title: "No call minutes left", body: "This community has used this month's call minutes." };
  }
  if (msg.includes("call_room_not_configured")) return { title: "Rooms aren't on yet", body: "Polynet Rooms aren't enabled on this server." };
  if (msg.includes("community_event_not_found")) return { title: "You can't join this call", body: "It isn't open to you." };
  return { title: "Couldn't connect", body: "Check your connection and try again." };
}

// RealtimeKit's parts in Polynet's colours and type.
const ROOM_DESIGN = {
  theme: "darkest" as const,
  fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif",
  borderRadius: "rounded" as const,
  colors: {
    brand: { 300: "#9aa1ec", 400: "#848ce3", 500: "#6f78d8", 600: "#5b63c7", 700: "#4a51a8" },
    background: { 1000: "#08090a", 900: "#0f1011", 800: "#15161a", 700: "#1c1d22", 600: "#23242a" },
    text: "#f4f4f5",
    "text-on-brand": "#ffffff",
    "video-bg": "#1b1c21",
    danger: "#c93338",
    success: "#3fb27f",
    warning: "#f59e0b",
  },
};

const MAX_TILES = 16;

// The Polynet mark, exact geometry (never redrawn), lit violet.
function GuideMark(props: { size: number; label?: string }) {
  return (
    <svg
      width={props.size}
      height={props.size}
      viewBox="12 -2 488 488"
      role={props.label ? "img" : undefined}
      aria-label={props.label}
      aria-hidden={props.label ? undefined : true}
    >
      <g transform="translate(256 242) scale(1.0157) translate(-259 -238)">
        <g fill="none" stroke="#B9A2FF" strokeWidth="26" strokeLinecap="round">
          <line x1="133" y1="148" x2="258" y2="205" />
          <line x1="133" y1="148" x2="72" y2="295" />
          <line x1="72" y1="295" x2="258" y2="205" />
          <line x1="258" y1="205" x2="382" y2="98" />
          <line x1="382" y1="98" x2="440" y2="268" />
          <line x1="258" y1="205" x2="440" y2="268" />
          <line x1="258" y1="205" x2="304" y2="378" />
          <line x1="304" y1="378" x2="440" y2="268" />
        </g>
        <g fill="#B9A2FF">
          <circle cx="133" cy="148" r="34" />
          <circle cx="258" cy="205" r="62" />
          <circle cx="382" cy="98" r="34" />
          <circle cx="440" cy="268" r="40" />
          <circle cx="304" cy="378" r="34" />
          <circle cx="72" cy="295" r="34" />
        </g>
      </g>
    </svg>
  );
}

function clockFrom(startMs: number, nowMs: number): string {
  const total = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h ? `${h}:` : ""}${h ? String(m).padStart(2, "0") : m}:${String(s).padStart(2, "0")}`;
}

function wallClock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function toChatLine(message: any, selfUserId: string | null): ChatLine | null {
  if (!message || message.type !== "text") return null;
  if (Array.isArray(message.targetUserIds) && message.targetUserIds.length > 0) return null;
  const text = String(message.message ?? "").trim();
  if (!text) return null;
  const at = typeof message.timeMs === "number" ? message.timeMs : new Date(message.time ?? Date.now()).getTime();
  return {
    id: String(message.id ?? `${at}:${message.userId}`),
    name: String(message.displayName ?? "Participant"),
    text,
    at,
    mine: Boolean(selfUserId && message.userId === selfUserId),
  };
}

function useElementSize<T extends HTMLElement>() {
  const [el, setEl] = useState<T | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    if (!el) return;
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return [setEl, size] as const;
}

function isPhoneLayout(): boolean {
  return typeof document !== "undefined" && document.documentElement.dataset.layout === "phone";
}

function MediaButton(props: {
  on: boolean;
  onLabel: string;
  offLabel: string;
  onIcon: ReactNode;
  offIcon: ReactNode;
  overlay?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`kit-callroom-round${props.on ? "" : " off"}${props.overlay ? " overlay" : ""}`}
      aria-label={props.on ? props.onLabel : props.offLabel}
      aria-pressed={!props.on}
      onClick={props.onClick}
    >
      <span aria-hidden="true">{props.on ? props.onIcon : props.offIcon}</span>
    </button>
  );
}

// One matching pill per device kind (mic, speaker, camera): the current one,
// a native list to switch. The mic pill shows its level so you see it hears you.
function DevicePill(props: { meeting: any; kind: "audio" | "speaker" | "video"; label: string; icon: ReactNode; level?: ReactNode }) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [current, setCurrent] = useState<string>("");
  const self = props.meeting?.self;
  useEffect(() => {
    let cancelled = false;
    const read = async () => {
      try {
        const list: MediaDeviceInfo[] =
          props.kind === "audio" ? await self.getAudioDevices() : props.kind === "video" ? await self.getVideoDevices() : await self.getSpeakerDevices();
        const now = self.getCurrentDevices?.() ?? {};
        if (cancelled) return;
        setDevices(list ?? []);
        setCurrent(String((now as any)[props.kind]?.deviceId ?? list?.[0]?.deviceId ?? ""));
      } catch {
        if (!cancelled) setDevices([]);
      }
    };
    void read();
    const onChange = () => void read();
    navigator.mediaDevices?.addEventListener?.("devicechange", onChange);
    return () => {
      cancelled = true;
      navigator.mediaDevices?.removeEventListener?.("devicechange", onChange);
    };
  }, [self, props.kind]);
  const chosen = devices.find((device) => device.deviceId === current) ?? devices[0] ?? null;
  const name = (chosen?.label || props.label).replace(/^Default - /, "").replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)$/i, "");
  const id = `kit-callroom-device-${props.kind}`;
  return (
    <label className="kit-callroom-device" htmlFor={id}>
      <span className="kit-callroom-device-icon" aria-hidden="true">{props.icon}</span>
      <span className="kit-callroom-device-name">{name}</span>
      {props.level}
      <ChevronDown size={15} className="kit-callroom-device-chev" aria-hidden="true" />
      <select
        id={id}
        aria-label={props.label}
        value={chosen?.deviceId ?? ""}
        disabled={devices.length === 0}
        onChange={(event) => {
          const next = devices.find((device) => device.deviceId === event.target.value);
          if (!next) return;
          setCurrent(next.deviceId);
          void self.setDevice(next).catch(() => {});
        }}
      >
        {devices.map((device) => (
          <option key={device.deviceId} value={device.deviceId}>{device.label || props.label}</option>
        ))}
      </select>
    </label>
  );
}

export function KitCallRoomModal<SessionT>(props: {
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
  title: string;
  podChannelId?: string | null;
  communityName?: string | null;
  session: SessionT | null;
  ensureSession?: EnsureSessionFn<SessionT>;
  preloadedJoin?: CloudJoinEventCallRoomResult | null;
  onClose: () => void;
}) {
  const [meeting, setMeeting] = useState<Meeting | null>(null);
  const [meta, setMeta] = useState<CloudJoinEventCallRoomResult | null>(null);
  const [error, setError] = useState<{ title: string; body: string } | null>(null);
  const [joining, setJoining] = useState(false);
  const [joined, setJoined] = useState(false);
  const [left, setLeft] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [joinedAt, setJoinedAt] = useState(Date.now());
  const [leftAt, setLeftAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [, setTick] = useState(0);
  const [activeSpeakerId, setActiveSpeakerId] = useState<string | null>(null);
  const [chat, setChat] = useState<ChatLine[]>([]);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [unread, setUnread] = useState(0);
  const [draft, setDraft] = useState("");
  const [inCallCount, setInCallCount] = useState<number | null>(null);
  const [cameNames, setCameNames] = useState<string[]>([]);
  const [kept, setKept] = useState<CloudCallMemoryMemberView | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef(panel);
  panelRef.current = panel;
  const [setStageEl, stage] = useElementSize<HTMLElement>();
  const phone = isPhoneLayout();

  const guideName = meta?.guide_name || "Guide";
  const guidePresent = Boolean(meta?.transcribe_on_end);
  const recording = Boolean(meta?.record_on_start);
  const isPrivate = meta?.call_visibility === "hosts_only";
  const title = meta?.title ?? props.title;
  const m: any = meeting;

  useEffect(() => {
    if (rootRef.current) provideRtkDesignSystem(rootRef.current, ROOM_DESIGN);
  }, []);

  // Get a room token from Polynet and start RealtimeKit (camera preview first).
  useEffect(() => {
    let cancelled = false;
    let instance: Meeting | null = null;
    const offs: Array<() => void> = [];
    void (async () => {
      setError(null);
      try {
        let room: CloudJoinEventCallRoomResult;
        if (props.preloadedJoin) {
          room = props.preloadedJoin;
        } else {
          const usable = props.ensureSession ? await resolveUsableSession(props.session, props.ensureSession) : props.session;
          if (!usable) throw new Error("auth_required");
          room = await joinCloudEventCallRoom({
            session: usable,
            communityId: props.communityId,
            eventId: props.eventId,
            occurrenceStartsAt: props.occurrenceStartsAt,
          });
        }
        if (cancelled) return;
        setMeta(room);
        instance = await RealtimeKitClient.init({ authToken: room.auth_token, defaults: { audio: true, video: true } });
        if (cancelled) {
          void instance.leave().catch(() => {});
          return;
        }
        const mm: any = instance;
        const rerender = () => setTick((n) => n + 1);
        const on = (emitter: any, event: string, fn: (...args: any[]) => void) => {
          emitter?.on?.(event, fn);
          offs.push(() => emitter?.off?.(event, fn));
        };
        on(mm.self, "roomJoined", () => {
          setJoined(true);
          setJoining(false);
          setJoinedAt(Date.now());
        });
        on(mm.self, "roomLeft", () => {
          if (cancelled) return;
          setLeftAt((prev) => prev ?? Date.now());
          setLeft(true);
        });
        for (const event of ["audioUpdate", "videoUpdate", "screenShareUpdate"]) on(mm.self, event, rerender);
        on(mm.participants?.joined, "participantJoined", (peer: any) => {
          const name = String(peer?.name ?? "").trim();
          if (name) setCameNames((prev) => (prev.includes(name) ? prev : [...prev, name]));
          rerender();
        });
        for (const event of ["participantLeft", "videoUpdate", "screenShareUpdate", "audioUpdate"]) {
          on(mm.participants?.joined, event, rerender);
        }
        on(mm.participants, "activeSpeaker", (payload: any) => setActiveSpeakerId(payload?.peerId ?? null));

        const selfUserId: string | null = mm.self?.userId ?? null;
        setChat((mm.chat?.messages ?? []).map((x: any) => toChatLine(x, selfUserId)).filter(Boolean) as ChatLine[]);
        on(mm.chat, "chatUpdate", (payload: any) => {
          if (payload?.action !== "add") return;
          const line = toChatLine(payload.message, selfUserId);
          if (!line) return;
          setChat((prev) => (prev.some((item) => item.id === line.id) ? prev : [...prev, line]));
          if (!line.mine && panelRef.current !== "chat") setUnread((n) => n + 1);
        });
        setMeeting(instance);
      } catch (err) {
        if (!cancelled) setError(friendlyJoinError(err));
      }
    })();
    return () => {
      cancelled = true;
      for (const off of offs) {
        try {
          off();
        } catch {
          // ignore listener cleanup errors
        }
      }
      if (instance) void instance.leave().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.communityId, props.eventId, props.occurrenceStartsAt, attempt]);

  // Lobby: how many people are already in.
  useEffect(() => {
    if (joined || left || !props.session) return;
    let cancelled = false;
    const read = () =>
      void getCloudEventCallRoomStatus({
        session: props.session as SessionT,
        communityId: props.communityId,
        eventId: props.eventId,
        occurrenceStartsAt: props.occurrenceStartsAt,
      })
        .then((status) => {
          if (!cancelled) setInCallCount(status.status === "live" ? status.attendee_count : 0);
        })
        .catch(() => {});
    read();
    const timer = window.setInterval(read, 10_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [joined, left, props.session, props.communityId, props.eventId, props.occurrenceStartsAt]);

  // After: watch what is being kept until it is all there.
  useEffect(() => {
    if (!left || !props.session) return;
    let cancelled = false;
    const read = () =>
      void listCloudCommunityCallLibrary({
        session: props.session,
        communityId: props.communityId,
        podChannelId: props.podChannelId ?? null,
      })
        .then((library) => {
          if (cancelled) return;
          setKept(
            library.calls.find(
              (item) => item.event_id === props.eventId && item.occurrence_starts_at === props.occurrenceStartsAt,
            ) ?? null,
          );
        })
        .catch(() => {});
    read();
    const timer = window.setInterval(read, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [left, props.session, props.communityId, props.podChannelId, props.eventId, props.occurrenceStartsAt]);

  useEffect(() => {
    if (!joined || left) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [joined, left]);

  useEffect(() => {
    if (panel !== "chat") return;
    setUnread(0);
    chatEndRef.current?.scrollIntoView({ block: "end" });
  }, [panel, chat.length]);

  const join = async () => {
    if (!m || joining) return;
    setJoining(true);
    try {
      await m.join();
    } catch {
      setJoining(false);
      setError({ title: "Couldn't join", body: "Check your connection and try again." });
    }
  };

  const leave = () => {
    setLeftAt(Date.now());
    setLeft(true);
    if (m) void m.leave().catch(() => {});
  };

  const rejoin = () => {
    setLeft(false);
    setLeftAt(null);
    setJoined(false);
    setJoining(false);
    setMeeting(null);
    setMeta(null);
    setError(null);
    setChat([]);
    setKept(null);
    setPanel(null);
    setAttempt((n) => n + 1);
  };

  const togglePanel = (next: Panel) => setPanel((current) => (current === next ? null : next));

  const sendChat = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || !m?.chat) return;
    setDraft("");
    void m.chat.sendTextMessage(text).catch(() => setDraft(text));
  };

  const self: Peer | null = m?.self ?? null;
  const others: Peer[] = (m?.participants?.joined?.toArray?.() as Peer[] | undefined) ?? [];
  const everyone: Peer[] = self ? [...others, self] : others;
  // Someone else's screen takes the stage. Your own never does (you'd see your
  // screen inside itself): you get a slim "You're presenting" bar instead.
  const sharer: Peer | null = others.find((peer) => peer?.screenShareEnabled) ?? null;
  const presenting = Boolean(self?.screenShareEnabled);
  const communityName = props.communityName?.trim() || "the community";

  const peerTile = (peer: Peer, size: { w: number; h: number }, extraClass = "") => (
    <RtkParticipantTile
      key={peer.id}
      className={`kit-callroom-tile${activeSpeakerId && peer.id === activeSpeakerId ? " speaking" : ""}${extraClass}`}
      participant={peer}
      meeting={m}
      nameTagPosition="bottom-left"
      style={{ width: size.w, height: size.h }}
    >
      <RtkNameTag participant={peer} meeting={m}>
        <RtkAudioVisualizer participant={peer} slot="start" />
      </RtkNameTag>
    </RtkParticipantTile>
  );

  const guideTile = (size: { w: number; h: number }, compact = false) => (
    <div className={`kit-callroom-guide${compact ? " compact" : ""}`} key="guide" style={{ width: size.w, height: size.h }}>
      <span className="kit-callroom-guide-light" style={{ width: size.h * 1.1, height: size.h * 1.1 }} aria-hidden="true" />
      <GuideMark size={Math.round(Math.min(96, size.h * (compact ? 0.42 : 0.34)))} label={guideName} />
      <span className="kit-callroom-tilename">
        <b>{guideName}</b>
        {compact ? null : <span className="kit-callroom-guide-state">Listening</span>}
      </span>
    </div>
  );

  // The stage, rearranged by how many are here (Meet's rules).
  let stageView: ReactNode = null;
  if (joined && m && stage.w > 0 && stage.h > 0) {
    if (sharer) {
      const colW = 236;
      const rest = everyone.filter((peer) => peer !== sharer);
      const shown = rest.slice(0, guidePresent ? 3 : 4);
      const hidden = rest.length - shown.length;
      stageView = (
        <div className="kit-callroom-share">
          <RtkScreenshareView participant={sharer} meeting={m} className="kit-callroom-sharescreen" />
          {phone ? null : (
            <div className="kit-callroom-column" style={{ width: colW }}>
              {guidePresent ? guideTile({ w: colW, h: 133 }, true) : null}
              {shown.map((peer) => peerTile(peer, { w: colW, h: 133 }))}
              {hidden > 0 ? <div className="kit-callroom-more" style={{ width: colW, height: 133 }}>+{hidden} others</div> : null}
            </div>
          )}
        </div>
      );
    } else if (others.length === 1 && self) {
      // Two people: the other person fills the stage; you (and the guide) small in the corner.
      const fit = fitTiles(1, stage.w, stage.h, 1);
      const pipW = phone ? 112 : 236;
      const pipH = Math.round((pipW * 9) / 16);
      stageView = (
        <div className="kit-callroom-spot">
          {peerTile(others[0], fit)}
          <div className="kit-callroom-pip">
            {guidePresent ? guideTile({ w: pipH, h: pipH }, true) : null}
            {peerTile(self, { w: pipW, h: pipH }, " pip")}
          </div>
        </div>
      );
    } else {
      type Slot = { kind: "guide" } | { kind: "peer"; peer: Peer } | { kind: "more"; count: number };
      const items: Slot[] = [
        ...(guidePresent ? [{ kind: "guide" as const }] : []),
        ...everyone.map((peer) => ({ kind: "peer" as const, peer })),
      ];
      const slots: Slot[] =
        items.length > MAX_TILES
          ? [...items.slice(0, MAX_TILES - 1), { kind: "more", count: items.length - (MAX_TILES - 1) }]
          : items;
      const fit = fitTiles(slots.length, stage.w, stage.h, phone ? 2 : 4);
      stageView = (
        <div className="kit-callroom-grid" style={{ width: stage.w }}>
          {slots.map((slot) =>
            slot.kind === "guide" ? (
              guideTile(fit)
            ) : slot.kind === "more" ? (
              <div key="more" className="kit-callroom-more" style={{ width: fit.w, height: fit.h }}>+{slot.count} others</div>
            ) : (
              peerTile(slot.peer, fit)
            ),
          )}
        </div>
      );
    }
  }

  const recNotice = recording ? (guidePresent ? `Recording · ${guideName} is listening` : "Recording") : guidePresent ? `${guideName} is listening` : null;
  const keptLine = isPrivate
    ? "This is a Private call: only hosts can open the replay and notes."
    : guidePresent
      ? `It's recorded. ${guideName} listens and writes the recap; the replay, transcript and chat go to Knowledge → Calls.`
      : recording
        ? "It's recorded. The replay and chat go to Knowledge → Calls."
        : "The chat is kept with the call in Knowledge → Calls.";

  // ---------- before: the lobby ----------
  const peopleLine = error
    ? error.body
    : inCallCount === null
      ? " "
      : inCallCount === 0
        ? "No one else is here yet."
        : `${inCallCount} ${inCallCount === 1 ? "person is" : "people are"} in the call.`;
  const lobby = (
    <div className="kit-callroom-lobby">
      <div className="kit-callroom-lobbybody">
        <div className="kit-callroom-preview-col">
          <div className="kit-callroom-preview">
            {m && self ? (
              <>
                <RtkParticipantTile participant={self} meeting={m} isPreview className="kit-callroom-previewtile">
                  <RtkNameTag participant={self} meeting={m} />
                </RtkParticipantTile>
                <div className="kit-callroom-previewctl">
                  <MediaButton
                    on={Boolean(self.audioEnabled)}
                    onLabel="Mute microphone"
                    offLabel="Turn microphone on"
                    onIcon={<Mic size={22} />}
                    offIcon={<MicOff size={22} />}
                    overlay
                    onClick={() => void (self.audioEnabled ? self.disableAudio() : self.enableAudio())}
                  />
                  <MediaButton
                    on={Boolean(self.videoEnabled)}
                    onLabel="Turn camera off"
                    offLabel="Turn camera on"
                    onIcon={<Video size={22} />}
                    offIcon={<VideoOff size={22} />}
                    overlay
                    onClick={() => void (self.videoEnabled ? self.disableVideo() : self.enableVideo())}
                  />
                </div>
              </>
            ) : (
              <span className="kit-callroom-previewmsg">
                {error ? (
                  "Your camera check opens with the room."
                ) : (
                  <>
                    <i className="kit-callroom-spinner" aria-hidden="true" />
                    Starting your camera…
                  </>
                )}
              </span>
            )}
          </div>
          {m && self ? (
            <div className="kit-callroom-devices">
              <DevicePill meeting={m} kind="audio" label="Microphone" icon={<Mic size={15} />}
                level={<span className="kit-callroom-level"><RtkAudioVisualizer participant={self} size="sm" /></span>} />
              <DevicePill meeting={m} kind="speaker" label="Speaker" icon={<Volume2 size={15} />} />
              <DevicePill meeting={m} kind="video" label="Camera" icon={<Video size={15} />} />
            </div>
          ) : null}
        </div>

        <div className="kit-callroom-lobbyside">
          <span className="kit-callroom-community">
            <span className="kit-callroom-community-mark" aria-hidden="true">{communityName.charAt(0).toUpperCase()}</span>
            {props.communityName ?? ""}
          </span>
          <span className="kit-callroom-eyebrow">{error ? error.title : joining ? "Joining…" : "Ready to join?"}</span>
          <h1>{title}</h1>
          <span className="kit-callroom-when">Today · {wallClock(props.occurrenceStartsAt)}</span>
          <p className="kit-callroom-lobbytext">{peopleLine}</p>
          {error ? (
            <button type="button" className="kit-callroom-primary wide" onClick={rejoin}>Try again</button>
          ) : (
            <button type="button" className="kit-callroom-primary wide" disabled={!m || joining} onClick={() => void join()}>
              {!m ? "Getting the room ready…" : joining ? "Joining…" : "Join now"}
            </button>
          )}
          {meta ? (
            <p className="kit-callroom-consent">
              {isPrivate ? <Lock size={13} aria-hidden="true" /> : recording ? <i className="kit-callroom-recdot" aria-hidden="true" /> : null}
              <span>{keptLine}</span>
            </p>
          ) : null}
          <button type="button" className="kit-callroom-textbtn" onClick={props.onClose}>Back to {communityName}</button>
        </div>
      </div>
    </div>
  );

  // ---------- after ----------
  const leftMinutes = leftAt ? Math.max(1, Math.round((leftAt - joinedAt) / 60000)) : null;
  const keptRows: Array<{ what: string; detail: string; status: string; tone: "done" | "working" | "guide" }> = [];
  const savedChat = kept?.chat_count ?? 0;
  if (chat.length > 0 || savedChat > 0) {
    const n = savedChat || chat.length;
    keptRows.push({
      what: "Chat",
      detail: `${n} ${n === 1 ? "message" : "messages"}, kept with the call`,
      status: savedChat > 0 ? "Saved" : "Saving",
      tone: savedChat > 0 ? "done" : "working",
    });
  }
  if (recording) {
    keptRows.push({
      what: "Video replay",
      detail: "Ready a few minutes after everyone leaves",
      status: kept?.has_recording ? "Saved" : "Saving",
      tone: kept?.has_recording ? "done" : "working",
    });
  }
  if (guidePresent) {
    const ready = Boolean(kept && kept.status === "ready" && kept.summary_md);
    keptRows.push({
      what: "Recap and transcript",
      detail: "Decisions, action items and open questions",
      status: ready ? "Ready" : `${guideName} is writing it`,
      tone: ready ? "done" : "guide",
    });
  }
  const openInKnowledge = () => {
    props.onClose();
    goToKnowledgeCalls();
  };
  const after = (
    <div className="kit-callroom-after">
      <div className="kit-callroom-afterbody">
        {guidePresent ? (
          <span className="kit-callroom-afterlight">
            <i aria-hidden="true" />
            <GuideMark size={60} />
          </span>
        ) : null}
        <h1>You left {title}</h1>
        <span className="kit-callroom-fine">
          {[
            leftMinutes ? `${leftMinutes} ${leftMinutes === 1 ? "minute" : "minutes"}` : null,
            cameNames.length
              ? `with ${cameNames.slice(0, 4).join(", ")}${cameNames.length > 4 ? ` and ${cameNames.length - 4} more` : ""}`
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        {keptRows.length ? (
          <section className="kit-callroom-kept" aria-label="What is being kept">
            {keptRows.map((row) =>
              row.tone === "done" ? (
                <button key={row.what} type="button" className="kit-callroom-keptrow open" onClick={openInKnowledge}>
                  <span className={`kit-callroom-keptmark ${row.tone}`} aria-hidden="true" />
                  <span className="kit-callroom-keptwhat">
                    <b>{row.what}</b>
                    <span>{row.detail}</span>
                  </span>
                  <span className="kit-callroom-keptstatus done">Open</span>
                </button>
              ) : (
                <div key={row.what} className="kit-callroom-keptrow">
                  <span className={`kit-callroom-keptmark ${row.tone}`} aria-hidden="true" />
                  <span className="kit-callroom-keptwhat">
                    <b>{row.what}</b>
                    <span>{row.detail}</span>
                  </span>
                  <span className={`kit-callroom-keptstatus ${row.tone}`}>{row.status}</span>
                </div>
              ),
            )}
          </section>
        ) : null}
        <p className="kit-callroom-fine">
          {isPrivate ? "Only hosts can open this call. " : ""}It all lands in Knowledge → Calls. You can close this; it finishes on its own.
        </p>
        <button type="button" className="kit-callroom-primary" onClick={props.onClose}>Back to {communityName}</button>
        <span className="kit-callroom-fine">
          Left by mistake? <button type="button" className="kit-callroom-link" onClick={rejoin}>Rejoin</button>
        </span>
      </div>
    </div>
  );

  const showLobby = !left && !joined;

  return (
    <div ref={rootRef} className={`kit-callroom-backdrop${phone ? " phone" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
      {left ? after : null}
      {showLobby && !m ? lobby : null}
      {m && !left ? (
        <RtkUiProvider meeting={m} showSetupScreen className="kit-callroom-provider">
          {showLobby ? lobby : null}
          {joined ? (
            <>
              <div className="kit-callroom-body">
                <main className="kit-callroom-stage" ref={setStageEl} aria-label="People in the call">
                  {recNotice ? (
                    <span className={`kit-callroom-recpill${recording ? " rec" : ""}`}>
                      {recording ? <i className="kit-callroom-recdot" aria-hidden="true" /> : null}
                      {recNotice}
                      {isPrivate ? <Lock size={11} aria-label="Private" /> : null}
                    </span>
                  ) : null}
                  {presenting ? (
                    <div className="kit-callroom-presenting" role="status">
                      <MonitorUp size={16} aria-hidden="true" />
                      <span>You're presenting to everyone</span>
                      <button type="button" onClick={() => void self?.disableScreenShare()}>Stop presenting</button>
                    </div>
                  ) : null}
                  {others.length === 0 && !sharer && !presenting ? (
                    <span className="kit-callroom-alone">You're the first one here. Others appear as they join.</span>
                  ) : null}
                  {stageView}
                </main>

                {panel ? (
                  <aside className="kit-callroom-side" aria-label="Chat, notes and people">
                    <div className="kit-callroom-tabs" role="tablist" aria-label="Side panel">
                      <button type="button" role="tab" aria-selected={panel === "chat"} className={panel === "chat" ? "on" : undefined} onClick={() => setPanel("chat")}>Chat</button>
                      {guidePresent ? (
                        <button type="button" role="tab" aria-selected={panel === "notes"} className={panel === "notes" ? "on" : undefined} onClick={() => setPanel("notes")}>Notes</button>
                      ) : null}
                      <button type="button" role="tab" aria-selected={panel === "people"} className={panel === "people" ? "on" : undefined} onClick={() => setPanel("people")}>People</button>
                      <button type="button" className="kit-callroom-sideclose" aria-label="Close panel" onClick={() => setPanel(null)}>
                        <X size={15} aria-hidden="true" />
                      </button>
                    </div>
                    {panel === "chat" ? (
                      <div className="kit-callroom-chat">
                        <div className="kit-callroom-chatlist" aria-live="polite">
                          {chat.length === 0 ? (
                            <p className="kit-callroom-fine">Messages are kept with the call{guidePresent ? ` and ${guideName} reads them for the recap` : ""}.</p>
                          ) : (
                            chat.map((line) => (
                              <div key={line.id} className="kit-callroom-msg">
                                <span className="kit-callroom-msg-meta"><b>{line.mine ? "You" : line.name}</b> · {wallClock(line.at)}</span>
                                <span className="kit-callroom-msg-text">{line.text}</span>
                              </div>
                            ))
                          )}
                          <div ref={chatEndRef} />
                        </div>
                        <form className="kit-callroom-composer" onSubmit={sendChat}>
                          <label htmlFor="kit-callroom-chat-input">Message everyone</label>
                          <input id="kit-callroom-chat-input" type="text" value={draft} maxLength={2000} autoComplete="off" placeholder="Say something…" onChange={(event) => setDraft(event.target.value)} />
                        </form>
                      </div>
                    ) : panel === "notes" ? (
                      <div className="kit-callroom-notes">
                        <span className="kit-callroom-notes-head">What {guideName} is catching</span>
                        <p>{guideName} is listening. When the call ends, the decisions, action items and open questions land in Knowledge → Calls with the replay, the transcript and the chat.</p>
                        <p className="kit-callroom-fine">
                          {isPrivate
                            ? "Private call: only hosts see the notes, and nothing goes into the community's memory."
                            : `Everyone on this call can see the notes afterwards. ${guideName} reads the chat too.`}
                        </p>
                      </div>
                    ) : (
                      <ul className="kit-callroom-people">
                        {guidePresent ? (
                          <li>
                            <span className="kit-callroom-avatar guide"><GuideMark size={16} /></span>
                            <span className="kit-callroom-personname">{guideName}</span>
                            <span className="kit-callroom-fine">Listening</span>
                          </li>
                        ) : null}
                        {everyone.map((peer) => (
                          <li key={peer.id}>
                            <span className="kit-callroom-avatar">{String(peer.name ?? "?").charAt(0)}</span>
                            <span className="kit-callroom-personname">{peer === self ? `${peer.name} (you)` : peer.name}</span>
                            {peer.audioEnabled ? null : <MicOff size={14} aria-label="Muted" />}
                          </li>
                        ))}
                      </ul>
                    )}
                  </aside>
                ) : null}
              </div>

              <nav className="kit-callroom-bottombar" aria-label="Call controls">
                <span className="kit-callroom-bartitle">
                  {wallClock(now)} <i aria-hidden="true">|</i> {title}
                  <span className="kit-callroom-elapsed"> · {clockFrom(joinedAt, now)}</span>
                </span>
                <div className="kit-callroom-barcenter">
                  <MediaButton
                    on={Boolean(self?.audioEnabled)}
                    onLabel="Mute microphone"
                    offLabel="Turn microphone on"
                    onIcon={<Mic size={20} />}
                    offIcon={<MicOff size={20} />}
                    onClick={() => void (self?.audioEnabled ? self.disableAudio() : self?.enableAudio())}
                  />
                  <MediaButton
                    on={Boolean(self?.videoEnabled)}
                    onLabel="Turn camera off"
                    offLabel="Turn camera on"
                    onIcon={<Video size={20} />}
                    offIcon={<VideoOff size={20} />}
                    onClick={() => void (self?.videoEnabled ? self.disableVideo() : self?.enableVideo())}
                  />
                  {phone ? null : (
                    <button
                      type="button"
                      className={`kit-callroom-round${self?.screenShareEnabled ? " active" : ""}`}
                      aria-label={self?.screenShareEnabled ? "Stop sharing your screen" : "Share your screen"}
                      aria-pressed={Boolean(self?.screenShareEnabled)}
                      onClick={() => void (self?.screenShareEnabled ? self.disableScreenShare() : self?.enableScreenShare())}
                    >
                      <MonitorUp size={20} aria-hidden="true" />
                    </button>
                  )}
                  <button type="button" className="kit-callroom-hangup" aria-label="Leave call" onClick={leave}>
                    <PhoneOff size={22} aria-hidden="true" />
                  </button>
                </div>
                <div className="kit-callroom-barright">
                  <button type="button" className={`kit-callroom-iconbtn${panel === "people" ? " on" : ""}`} aria-label={`People, ${everyone.length} in the call`} onClick={() => togglePanel("people")}>
                    <Users size={19} aria-hidden="true" />
                    <span className="kit-callroom-iconcount">{everyone.length}</span>
                  </button>
                  <button type="button" className={`kit-callroom-iconbtn${panel === "chat" ? " on" : ""}`} aria-label={unread ? `Chat, ${unread} new` : "Chat"} onClick={() => togglePanel("chat")}>
                    <MessageSquare size={19} aria-hidden="true" />
                    {unread > 0 ? <span className="kit-callroom-dotbadge" aria-hidden="true" /> : null}
                  </button>
                  {guidePresent ? (
                    <button type="button" className={`kit-callroom-iconbtn${panel === "notes" ? " on" : ""}`} aria-label={`What ${guideName} is catching`} onClick={() => togglePanel("notes")}>
                      <GuideMark size={20} />
                    </button>
                  ) : null}
                </div>
              </nav>
            </>
          ) : null}
          <RtkParticipantsAudio meeting={m} />
          <RtkDialogManager meeting={m} />
          <RtkNotifications meeting={m} />
        </RtkUiProvider>
      ) : null}
    </div>
  );
}
