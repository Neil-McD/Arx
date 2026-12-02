// The Polynet Room: our own call screen on top of Cloudflare RealtimeKit.
// RealtimeKit's maintained pieces draw the hard parts (camera/mic setup,
// participant video, remote audio, permission dialogs, the media toggles);
// the layout around them is Polynet's: a quiet header, the video grid with
// the guide's own tile on Chief of Staff, a Notes / Chat panel and four
// controls at the bottom.
import { useEffect, useRef, useState, type FormEvent } from "react";
import RealtimeKitClient from "@cloudflare/realtimekit";
import {
  RtkAudioVisualizer,
  RtkCameraToggle,
  RtkDialogManager,
  RtkMicToggle,
  RtkNameTag,
  RtkNotifications,
  RtkParticipantTile,
  RtkParticipantsAudio,
  RtkScreenShareToggle,
  RtkScreenshareView,
  RtkSetupScreen,
  RtkUiProvider,
  RtkWaitingScreen,
  provideRtkDesignSystem,
} from "@cloudflare/realtimekit-react-ui";
import { Lock, MessageSquare, X } from "lucide-react";
import { joinCloudEventCallRoom } from "../../../../shared/cloudCommunityCallRoomsGateway";
import { resolveUsableSession, type EnsureSessionFn } from "../../../../shared/ensureUsableSession";
import type { CloudJoinEventCallRoomResult } from "../../../../shared/polynetCallRoom";
import { Btn } from "./kit";
import "./KitCallRoomModal.css";

type Meeting = Awaited<ReturnType<typeof RealtimeKitClient.init>>;
type Peer = any;
type ChatLine = { id: string; name: string; text: string; at: number; mine: boolean };

function friendlyJoinError(err: unknown): string {
  const msg = String((err as Error)?.message ?? "");
  if (msg.includes("call_room_plan_required")) {
    return "Built-in Polynet Rooms require the Guide or Chief of Staff plan.";
  }
  if (msg.includes("call_room_not_configured")) {
    return "Built-in Polynet Rooms aren't enabled on this server yet.";
  }
  if (msg.includes("call_room_too_early")) {
    return "This room opens 15 minutes before the call starts (or as soon as a host joins).";
  }
  if (msg.includes("call_room_ended")) {
    return "This call has already ended.";
  }
  if (msg.includes("call_room_room_full")) {
    return "This room is currently at capacity for this community's plan.";
  }
  if (msg.includes("call_room_monthly_limit_reached")) {
    return "This community has reached its monthly built-in call minutes allowance.";
  }
  if (msg.includes("community_event_not_found")) {
    return "You don't have access to this call room.";
  }
  return "Couldn't connect to the call room right now. Please try again.";
}

// RealtimeKit's own parts, in Polynet's colours and type.
const ROOM_DESIGN = {
  theme: "darkest" as const,
  fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif",
  borderRadius: "rounded" as const,
  colors: {
    brand: { 300: "#9aa1ec", 400: "#848ce3", 500: "#6f78d8", 600: "#5b63c7", 700: "#4a51a8" },
    background: { 1000: "#08090a", 900: "#0f1011", 800: "#15161a", 700: "#1c1d22", 600: "#23242a" },
    text: "#f4f4f5",
    "text-on-brand": "#ffffff",
    "video-bg": "#15161a",
    danger: "#c93338",
    success: "#3fb27f",
    warning: "#f59e0b",
  },
};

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
  const mm = String(m).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

function gridColumns(count: number): number {
  if (count <= 1) return 1;
  if (count <= 4) return 2;
  if (count <= 9) return 3;
  return 4;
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

export function KitCallRoomModal<SessionT>(props: {
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
  title: string;
  session: SessionT | null;
  ensureSession?: EnsureSessionFn<SessionT>;
  onClose: () => void;
}) {
  const [meeting, setMeeting] = useState<Meeting | null>(null);
  const [meta, setMeta] = useState<CloudJoinEventCallRoomResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(true);
  const [joined, setJoined] = useState(false);
  // RealtimeKit's own screen state: setup → waiting → joined → ended.
  const [uiState, setUiState] = useState<string>("idle");
  // After leaving: say what is being kept and where, instead of vanishing.
  const [left, setLeft] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [joinedAt, setJoinedAt] = useState<number>(Date.now());
  const [now, setNow] = useState(Date.now());
  const [, setTick] = useState(0);
  const [activeSpeakerId, setActiveSpeakerId] = useState<string | null>(null);
  const [chat, setChat] = useState<ChatLine[]>([]);
  const [panel, setPanel] = useState<"notes" | "chat">("notes");
  const [panelOpen, setPanelOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [draft, setDraft] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  const panelRef = useRef(panel);
  panelRef.current = panel;

  const guideName = meta?.guide_name || "Guide";
  // The guide is present on Chief of Staff (it writes the recap from this call).
  const guidePresent = Boolean(meta?.transcribe_on_end);
  const recording = Boolean(meta?.record_on_start);

  useEffect(() => {
    if (rootRef.current) provideRtkDesignSystem(rootRef.current, ROOM_DESIGN);
  }, []);

  useEffect(() => {
    if (guidePresent) return;
    setPanel("chat");
  }, [guidePresent]);

  // Join: ask Polynet for a room token, then hand it to RealtimeKit.
  useEffect(() => {
    let cancelled = false;
    let instance: Meeting | null = null;
    const offs: Array<() => void> = [];

    void (async () => {
      setConnecting(true);
      setError(null);
      try {
        const usable = props.ensureSession
          ? await resolveUsableSession(props.session, props.ensureSession)
          : props.session;
        if (!usable) throw new Error("auth_required");
        const joinedRoom = await joinCloudEventCallRoom({
          session: usable,
          communityId: props.communityId,
          eventId: props.eventId,
          occurrenceStartsAt: props.occurrenceStartsAt,
        });
        if (cancelled) return;
        setMeta(joinedRoom);

        instance = await RealtimeKitClient.init({
          authToken: joinedRoom.auth_token,
          defaults: { audio: true, video: true },
        });
        if (cancelled) {
          void instance.leave().catch(() => {});
          return;
        }
        const m: any = instance;
        const rerender = () => setTick((n) => n + 1);
        const on = (emitter: any, event: string, fn: (...args: any[]) => void) => {
          emitter?.on?.(event, fn);
          offs.push(() => emitter?.off?.(event, fn));
        };
        on(m.self, "roomJoined", () => {
          setJoined(true);
          setJoinedAt(Date.now());
        });
        on(m.self, "roomLeft", () => {
          if (!cancelled) setLeft(true);
        });
        for (const event of ["participantJoined", "participantLeft", "videoUpdate", "screenShareUpdate", "audioUpdate"]) {
          on(m.participants?.joined, event, rerender);
        }
        on(m.self, "videoUpdate", rerender);
        on(m.self, "screenShareUpdate", rerender);
        on(m.participants, "activeSpeaker", (payload: any) => setActiveSpeakerId(payload?.peerId ?? null));

        const selfUserId: string | null = m.self?.userId ?? null;
        const seed = (m.chat?.messages ?? [])
          .map((message: any) => toChatLine(message, selfUserId))
          .filter(Boolean) as ChatLine[];
        setChat(seed);
        on(m.chat, "chatUpdate", (payload: any) => {
          if (payload?.action !== "add") return;
          const line = toChatLine(payload.message, selfUserId);
          if (!line) return;
          setChat((prev) => (prev.some((item) => item.id === line.id) ? prev : [...prev, line]));
          if (!line.mine && panelRef.current !== "chat") setUnread((n) => n + 1);
        });

        setMeeting(instance);
      } catch (err) {
        if (!cancelled) setError(friendlyJoinError(err));
      } finally {
        if (!cancelled) setConnecting(false);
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

  useEffect(() => {
    if (!joined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [joined]);

  useEffect(() => {
    if (panel === "chat") {
      setUnread(0);
      chatEndRef.current?.scrollIntoView({ block: "end" });
    }
  }, [panel, chat.length]);

  // Read fresh on every render: RealtimeKit events above trigger the re-render.
  const people: Peer[] = meeting
    ? [(meeting as any).self, ...(((meeting as any).participants?.joined?.toArray?.() as Peer[]) ?? [])].filter(Boolean)
    : [];

  const sharer: Peer | null = people.find((peer) => peer?.screenShareEnabled) ?? null;

  const leave = () => {
    if (meeting) void meeting.leave().catch(() => {});
    setLeft(true);
  };

  const rejoin = () => {
    setLeft(false);
    setJoined(false);
    setUiState("idle");
    setMeeting(null);
    setChat([]);
    setAttempt((n) => n + 1);
  };

  const sendChat = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    const m: any = meeting;
    if (!text || !m?.chat) return;
    setDraft("");
    void m.chat.sendTextMessage(text).catch(() => setDraft(text));
  };

  const title = meta?.title ?? props.title;
  const tileCount = people.length + (guidePresent ? 1 : 0);

  const guideTile = guidePresent ? (
    <div className="kit-callroom-guide" key="guide">
      <span className="kit-callroom-guide-light" aria-hidden="true" />
      <GuideMark size={sharer ? 40 : 96} label={guideName} />
      <span className="kit-callroom-tilename">
        <b>{guideName}</b>
        <span className="kit-callroom-guide-state">
          <i aria-hidden="true" />
          Listening
        </span>
      </span>
    </div>
  ) : null;

  const tiles = people.map((peer) => (
    <RtkParticipantTile
      key={peer.id}
      className={`kit-callroom-tile${activeSpeakerId && peer.id === activeSpeakerId ? " speaking" : ""}`}
      participant={peer}
      meeting={meeting as any}
      nameTagPosition="bottom-left"
    >
      <RtkNameTag participant={peer} meeting={meeting as any}>
        <RtkAudioVisualizer participant={peer} slot="start" />
      </RtkNameTag>
    </RtkParticipantTile>
  ));

  const statusText = recording
    ? guidePresent
      ? `Recording · ${guideName} is listening`
      : "Recording"
    : guidePresent
      ? `${guideName} is listening`
      : null;

  return (
    <div
      ref={rootRef}
      className="kit-callroom-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      {left ? (
        <div className="kit-callroom-after">
          {guidePresent ? <GuideMark size={44} /> : null}
          <h2>You&apos;ve left {title}</h2>
          <p>
            {guidePresent
              ? `${guideName} is putting together the recap: decisions, action items and questions. It lands in Knowledge → Calls with the replay, the transcript and the chat a few minutes after everyone leaves.`
              : recording
                ? "The replay and the chat land in Knowledge → Calls a few minutes after everyone leaves."
                : "The chat is kept with the call in Knowledge → Calls."}
          </p>
          {meta?.call_visibility === "hosts_only" ? (
            <p className="kit-callroom-fine">This was a Private call: only hosts can open it.</p>
          ) : null}
          <div className="kit-callroom-after-acts">
            <Btn go onClick={rejoin}>Rejoin</Btn>
            <Btn onClick={props.onClose}>Back to the event</Btn>
          </div>
        </div>
      ) : null}

      {meeting && !left ? (
      <RtkUiProvider
        meeting={meeting as any}
        showSetupScreen
        className="kit-callroom-provider"
        onRtkStatesUpdate={(event: any) => {
          const next = String(event?.detail?.meeting ?? "");
          if (!next) return;
          setUiState(next);
          if (next === "joined") setJoined(true);
          if (next === "ended") setLeft(true);
        }}
      >
      {!joined && uiState === "waiting" ? <RtkWaitingScreen /> : null}
      {!joined && uiState !== "waiting" ? (
        <div className="kit-callroom-setup">
          <RtkSetupScreen meeting={meeting as any} />
          <Btn small onClick={props.onClose}>Not now</Btn>
        </div>
      ) : null}

      {joined ? (
        <>
          <header className="kit-callroom-bar">
            <div className="kit-callroom-bar-left">
              <span className="kit-callroom-title">{title}</span>
              {meta?.call_visibility === "hosts_only" ? (
                <span className="kit-callroom-pill private">
                  <Lock size={11} aria-hidden="true" />
                  Private
                </span>
              ) : null}
            </div>
            <div className="kit-callroom-bar-right">
              {statusText ? (
                <span className={`kit-callroom-pill${recording ? " rec" : ""}`}>
                  {recording ? <i className="kit-callroom-recdot" aria-hidden="true" /> : null}
                  {statusText}
                </span>
              ) : null}
              <span className="kit-callroom-clock">{clockFrom(joinedAt, now)}</span>
            </div>
          </header>

          <div className="kit-callroom-body">
            <main className="kit-callroom-stage" aria-label="People in the call">
              {sharer ? (
                <div className="kit-callroom-share">
                  <RtkScreenshareView participant={sharer} meeting={meeting as any} className="kit-callroom-sharescreen" />
                  <div className="kit-callroom-strip">
                    {guideTile}
                    {tiles}
                  </div>
                </div>
              ) : (
                <div
                  className="kit-callroom-grid"
                  style={{ gridTemplateColumns: `repeat(${gridColumns(tileCount)}, minmax(0, 1fr))` }}
                >
                  {guideTile}
                  {tiles}
                </div>
              )}
            </main>

            <aside className={`kit-callroom-side${panelOpen ? " open" : ""}`} aria-label="Notes and chat">
              <div className="kit-callroom-tabs" role="tablist" aria-label="Side panel">
                {guidePresent ? (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={panel === "notes"}
                    className={panel === "notes" ? "on" : undefined}
                    onClick={() => setPanel("notes")}
                  >
                    <i className="kit-callroom-dot" aria-hidden="true" />
                    Notes
                  </button>
                ) : null}
                <button
                  type="button"
                  role="tab"
                  aria-selected={panel === "chat"}
                  className={panel === "chat" ? "on" : undefined}
                  onClick={() => setPanel("chat")}
                >
                  Chat
                  {unread > 0 ? <span className="kit-callroom-count">{unread}</span> : null}
                </button>
                <button
                  type="button"
                  className="kit-callroom-sideclose"
                  aria-label="Close panel"
                  onClick={() => setPanelOpen(false)}
                >
                  <X size={15} aria-hidden="true" />
                </button>
              </div>

              {panel === "notes" && guidePresent ? (
                <div className="kit-callroom-notes">
                  <span className="kit-callroom-notes-head">What {guideName} is catching</span>
                  <p>
                    {guideName} is listening. When the call ends, the decisions, action items and open
                    questions land in Knowledge → Calls with the replay, the transcript and this chat.
                  </p>
                  <p className="kit-callroom-fine">
                    {meta?.call_visibility === "hosts_only"
                      ? "This is a Private call: only hosts see the notes and replay, and nothing goes into the community's memory."
                      : `Everyone on this call can see the notes afterwards. ${guideName} reads the chat too.`}
                  </p>
                </div>
              ) : (
                <div className="kit-callroom-chat">
                  <div className="kit-callroom-chatlist" aria-live="polite">
                    {chat.length === 0 ? (
                      <p className="kit-callroom-fine">
                        Messages here are kept with the call{guidePresent ? ` and ${guideName} reads them for the recap` : ""}.
                      </p>
                    ) : (
                      chat.map((line) => (
                        <div key={line.id} className="kit-callroom-msg">
                          <span className="kit-callroom-msg-meta">
                            <b>{line.mine ? "You" : line.name}</b> · {clockFrom(joinedAt, Math.max(joinedAt, line.at))}
                          </span>
                          <span className="kit-callroom-msg-text">{line.text}</span>
                        </div>
                      ))
                    )}
                    <div ref={chatEndRef} />
                  </div>
                  <form className="kit-callroom-composer" onSubmit={sendChat}>
                    <label htmlFor="kit-callroom-chat-input">Message everyone</label>
                    <input
                      id="kit-callroom-chat-input"
                      type="text"
                      value={draft}
                      maxLength={2000}
                      autoComplete="off"
                      placeholder="Say something…"
                      onChange={(event) => setDraft(event.target.value)}
                    />
                  </form>
                </div>
              )}
            </aside>
          </div>

          <nav className="kit-callroom-controls" aria-label="Call controls">
            <RtkMicToggle meeting={meeting as any} size="lg" />
            <RtkCameraToggle meeting={meeting as any} size="lg" />
            <RtkScreenShareToggle meeting={meeting as any} size="lg" />
            <button
              type="button"
              className="kit-callroom-paneltoggle"
              aria-label={panelOpen ? "Hide notes and chat" : "Show notes and chat"}
              aria-pressed={panelOpen}
              onClick={() => setPanelOpen((open) => !open)}
            >
              <MessageSquare size={18} aria-hidden="true" />
              {unread > 0 ? <span className="kit-callroom-count">{unread}</span> : null}
            </button>
            <button type="button" className="kit-callroom-leave" onClick={leave}>
              Leave
            </button>
          </nav>

        </>
      ) : null}

      <RtkParticipantsAudio meeting={meeting as any} />
      <RtkDialogManager meeting={meeting as any} />
      <RtkNotifications meeting={meeting as any} />
      </RtkUiProvider>
      ) : null}

      {!meeting && !left ? (
        <div className="kit-callroom-center">
          {connecting ? (
            <>
              <h3>Joining room…</h3>
              <p>Setting up your camera, microphone, and Polynet room connection.</p>
            </>
          ) : (
            <>
              <h3>Can&apos;t join right now</h3>
              <p>{error ?? "Couldn't connect to the call room right now. Please try again."}</p>
              <Btn onClick={props.onClose}>Back to event</Btn>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
