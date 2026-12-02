// Design system v1: Events (Nov 16 mock). What's next first: the next event
// as a card, then Later as rows, then Past, folded while anything is coming
// up. Nothing sits beside the list until you pick an event: then the right
// column says when, where, what to know and who sees it, and holds what a
// host can do to it. A host adds an event with a button and a plain form in
// that same column (KitEventForm). Cancelling asks in the panel, never in a
// browser box.
//
// Nobody is asked whether they are coming (Neil, Nov 14 and Nov 15: not
// needed). Who came and recaps are not shown either: calls happen off
// Polynet, so it can't know.
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CalendarPlus, ChevronDown, ChevronRight, MapPin, Plus, Repeat, Video, X } from "lucide-react";
import { getCloudEventCallRoomStatus } from "../../../../shared/cloudCommunityCallRoomsGateway";
import type {
  CloudCommunityEvent,
  CloudCommunityEventCancelOptions,
} from "../../../../shared/cloudCommunityEventsGateway";
import { communityEventPhase } from "../../../../shared/communityEventLifecycle";
import { resolveUsableSession } from "../../../../shared/ensureUsableSession";
import type { CloudEventCallRoomStatus } from "../../../../shared/polynetCallRoom";
import { useRouteDetail, writeRouteDetail } from "../../../../shared/routeDetails";
import { eventAddressKey, eventIdFromAddressKey } from "../../../../shared/webAppRouteState";
import { resilientImport } from "../lib/resilientLazy";
import { registerMobilePageBack } from "../components/CommunityPageHeader";

const KitCallRoomModal = lazy(() =>
  resilientImport(() => import("./KitCallRoomModal")).then((module) => ({
    default: module.KitCallRoomModal,
  })),
);
import {
  buildRollingEventsCalendar,
  formatCalendarDayHeading,
  formatCalendarDayShort,
} from "../components/communityEventsCalendar";
import {
  earlierCancelledOccurrencesForEvent,
  eventDateBlock,
  eventDayWord,
  eventRepeatWord,
  featuredEventLabel,
} from "../components/communityEventsList";
import { Btn, cx, Icon, KitApp, Rail, useMinWidth, usePhoneLayout } from "./kit";
import { KitCallMemoryPanel } from "./KitCallMemoryPanel";
import { PanelAction, PanelPart } from "./KitPanel";

// "1:00 pm", as the mock has it (the reader's own time).
export function eventClock(startsAtIso: string): string {
  return new Date(startsAtIso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/\s+/g, " ").toLowerCase();
}

// "Online · Zoom", "The Foundry", or nothing when the host hasn't said.
export function eventPlaceWord(event: Pick<CloudCommunityEvent, "location_type" | "location_label">): string {
  if (event.location_type === "online") return event.location_label ? `Online · ${event.location_label}` : "Online";
  if (event.location_type === "physical") return event.location_label || "In person";
  return event.location_label || "";
}

// "Tomorrow · in 21 hours", "Thursday · in 3 days": how soon, in words.
export function eventSoonWord(startsAtIso: string, now: number): string {
  const day = eventDayWord(startsAtIso, now);
  const minutes = Math.round((Date.parse(startsAtIso) - now) / 60000);
  if (minutes <= 0) return day;
  if (minutes < 60) return `${day} · in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${day} · in ${hours} ${hours === 1 ? "hour" : "hours"}`;
  const days = Math.round(hours / 24);
  return days < 14 ? `${day} · in ${days} days` : day;
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
// The page says once that times are yours, so a time doesn't repeat it.
const yours = (primary: string) => primary.replace(/\s*·\s*your time$/i, "");

const CALENDAR_WEEKDAYS = ["S", "M", "T", "W", "T", "F", "S"] as const;

export function EventsCalendarPanel(props: {
  events: readonly CloudCommunityEvent[];
  now: number;
  loading?: boolean;
  canManage: boolean;
  formOpen?: boolean;
  selectedDayKey: string | null;
  onSelectDay: (dayKey: string | null) => void;
  onPickEvent: (eventId: string) => void;
  onNewForDay: (dayKey: string) => void;
}) {
  const calendar = useMemo(
    () => buildRollingEventsCalendar(props.events, props.now),
    [props.events, props.now],
  );
  const selectedDay = props.selectedDayKey
    ? calendar.days.find((day) => day.dayKey === props.selectedDayKey) ?? null
    : null;
  const summaryText = (() => {
    if (props.loading) return null;
    if (calendar.upcomingCount30d === 0 && calendar.cancelledCount30d === 0) {
      return props.canManage
        ? "Nothing scheduled in the next 30 days. Pick any day to add one."
        : "Nothing scheduled in the next 30 days.";
    }
    const parts: string[] = [];
    if (calendar.upcomingCount30d > 0) {
      parts.push(`${calendar.upcomingCount30d} ${calendar.upcomingCount30d === 1 ? "event" : "events"} in the next 30 days`);
    }
    if (calendar.cancelledCount30d > 0) {
      parts.push(`${calendar.cancelledCount30d} cancelled`);
    }
    return `${parts.join(" · ")}. Pick a day to view it.`;
  })();

  return (
    <div className={cx("evcal")}>
      <PanelPart label="Next 30 days" fact={calendar.rangeLabel}>
        <div className={cx("evcal-grid-wrap")}>
          <div className={cx("evcal-dow")} aria-hidden="true">
            {CALENDAR_WEEKDAYS.map((weekday, index) => <span key={index}>{weekday}</span>)}
          </div>
          <div className={cx("evcal-grid")} role="grid" aria-label="Next 30 days calendar">
            {calendar.days.map((day) => {
              const selected = selectedDay?.dayKey === day.dayKey;
              const statusParts: string[] = [];
              if (day.liveCount > 0) statusParts.push(`${day.liveCount} ${day.liveCount === 1 ? "event" : "events"}`);
              if (day.cancelledCount > 0) statusParts.push(`${day.cancelledCount} cancelled`);
              const dayAria = `${formatCalendarDayHeading(day.dayKey, props.now)}${statusParts.length ? ` · ${statusParts.join(", ")}` : " · Nothing scheduled"}`;
              return (
                <button
                  key={day.dayKey}
                  type="button"
                  className={cx(
                    "evcal-day",
                    day.isPast && "past",
                    day.isToday && "today",
                    day.liveCount > 0 && "has",
                    day.isMonthStart && "mstart",
                    selected && "on",
                  )}
                  aria-label={dayAria}
                  aria-pressed={selected}
                  onClick={() => props.onSelectDay(selected ? null : day.dayKey)}
                >
                  {day.isMonthStart ? <span className={cx("evcal-mon")} aria-hidden="true">{day.monthShort}</span> : null}
                  <span className={cx("evcal-num")}>{day.dayNumber}</span>
                  <span className={cx("evcal-dots")} aria-hidden="true">
                    {day.liveCount > 0 ? <i /> : null}
                    {day.cancelledCount > 0 ? <i className={cx("bad")} /> : null}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </PanelPart>
      {selectedDay ? (
        <PanelPart
          label={formatCalendarDayHeading(selectedDay.dayKey, props.now)}
          action={<PanelAction onClick={() => props.onSelectDay(null)}>Clear</PanelAction>}
        >
          {selectedDay.events.length > 0 ? (
            <div className={cx("evcal-list")}>
              {selectedDay.events.map((event) => {
                const cancelled = event.status === "cancelled";
                const meta = [
                  eventClock(event.starts_at),
                  cancelled ? (event.cancellation_note || "Cancelled") : eventPlaceWord(event),
                ].filter(Boolean).join(" · ");
                return (
                  <button
                    key={event.id}
                    type="button"
                    className={cx("evcal-item", cancelled && "cancelled")}
                    onClick={() => props.onPickEvent(event.id)}
                  >
                    <span className={cx("evcal-item-t")}>
                      <b>
                        <span>{event.title}</span>
                        {cancelled ? <span className={cx("evtag bad")}>Cancelled</span> : null}
                      </b>
                      <small>{meta}</small>
                    </span>
                    <ChevronRight size={14} strokeWidth={1.8} aria-hidden="true" className={cx("evcal-item-go")} />
                  </button>
                );
              })}
            </div>
          ) : (
            <p className={cx("evcal-empty")}>Nothing scheduled.</p>
          )}
          {props.canManage && !selectedDay.isPast ? (
            <button
              type="button"
              className={cx("la evcal-add")}
              disabled={Boolean(props.formOpen)}
              onClick={() => props.onNewForDay(selectedDay.dayKey)}
            >
              <Plus size={13} aria-hidden="true" />Add an event for {formatCalendarDayShort(selectedDay.dayKey)}
            </button>
          ) : null}
        </PanelPart>
      ) : summaryText ? (
        <p className={cx("evcal-summary")}>{summaryText}</p>
      ) : null}
    </div>
  );
}

export function KitEventsList(props: {
  featured: CloudCommunityEvent | null;
  comingUp: CloudCommunityEvent[];
  cancelled?: CloudCommunityEvent[];
  past: CloudCommunityEvent[];
  // Full un-deduplicated occurrences for the 30-day right-panel calendar
  // (so every future date of a repeating series appears on its own day).
  calendarEvents?: CloudCommunityEvent[];
  loading?: boolean;
  skeleton?: ReactNode;
  now: number;
  canManage: boolean;
  communityId?: string | null;
  communityName: string | null;
  session?: unknown;
  ensureSession?: (session: any) => Promise<any | null>;
  // The reader's time first, then the event's own when they differ.
  timeLabel: (event: CloudCommunityEvent) => { primary: string; secondary: string | null };
  calendarUrl: (event: CloudCommunityEvent) => string;
  // The add-or-change form while it is open, and which event it is changing.
  form: ReactNode | null;
  onCloseForm?: () => void;
  editingId: string | null;
  onNew: (dayKey?: string | null) => void;
  onEdit: (event: CloudCommunityEvent) => void;
  onCancel: (event: CloudCommunityEvent, options?: CloudCommunityEventCancelOptions) => Promise<unknown> | void;
  onRestore?: (event: CloudCommunityEvent) => Promise<unknown> | void;
  onSetPublic: (event: CloudCommunityEvent, isPublic: boolean) => Promise<unknown> | void;
  // Where the right column's content goes (the page's rail).
  renderRail: (rail: ReactNode) => ReactNode;
}) {
  // The event picked is part of the address (/events/<event>): a refresh,
  // Back and a link keep it; picking one is a step back can return from.
  const pickedId = eventIdFromAddressKey(useRouteDetail("event"));
  const setPickedId = (id: string | null) => writeRouteDetail("event", id ? eventAddressKey(id) : null);
  const [selectedDayKey, setSelectedDayKey] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [cancelNote, setCancelNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [pastOpen, setPastOpen] = useState(false);
  const [activeCallRoom, setActiveCallRoom] = useState<{
    eventId: string;
    occurrenceStartsAt: number;
    title: string;
    podChannelId?: string | null;
  } | null>(null);
  const [pickedRoomStatus, setPickedRoomStatus] = useState<CloudEventCallRoomStatus | null>(null);

  const featured = props.featured;
  const label = featured ? featuredEventLabel(featured, props.now) : null;
  const upcoming = [featured, ...props.comingUp].filter((event): event is CloudCommunityEvent => Boolean(event));
  const cancelledList = props.cancelled ?? [];
  const all = [...upcoming, ...cancelledList, ...props.past];
  const calendarSource = props.calendarEvents ?? all;
  const picked = all.find((event) => event.id === pickedId)
    ?? calendarSource.find((event) => event.id === pickedId)
    ?? null;
  const isPast = (event: CloudCommunityEvent) =>
    props.past.some((row) => row.id === event.id) || communityEventPhase(event, props.now) === "past";
  const isCancelled = (event: CloudCommunityEvent) => event.status === "cancelled";
  const isSeries = (event: CloudCommunityEvent) => event.recurrence_frequency !== "none";
  // An event that is gone (past or not in the months shown) is simply
  // not shown; the address is left alone, since the list may still be loading.
  useEffect(() => { setAsking(false); setCancelNote(""); }, [pickedId]);
  // Load live Polynet Room status when a Polynet Room event is selected.
  useEffect(() => {
    setPickedRoomStatus(null);
    if (
      !picked ||
      picked.call_room_provider !== "polynet" ||
      picked.status === "cancelled" ||
      !props.communityId ||
      !props.ensureSession
    ) {
      return;
    }
    const occStart = Date.parse(picked.starts_at);
    if (!Number.isFinite(occStart)) return;
    let cancelled = false;
    void (async () => {
      try {
        const usable = await resolveUsableSession(props.session ?? null, props.ensureSession!);
        if (!usable || cancelled) return;
        const status = await getCloudEventCallRoomStatus({
          session: usable,
          communityId: props.communityId!,
          eventId: picked.parent_event_id,
          occurrenceStartsAt: occStart,
        });
        if (!cancelled) setPickedRoomStatus(status);
      } catch {
        // Silent if unauthenticated or unavailable.
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked?.id, picked?.call_room_provider, picked?.status, props.communityId, activeCallRoom]);
  // Escape puts down what was picked (the form has its own).
  useEffect(() => {
    if (!pickedId || props.form) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) setPickedId(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pickedId, props.form]);

  const cancel = async (event: CloudCommunityEvent, options?: CloudCommunityEventCancelOptions) => {
    setBusy(event.id);
    try { await props.onCancel(event, options); } finally { setBusy(null); setAsking(false); setCancelNote(""); }
  };
  const restore = async (event: CloudCommunityEvent) => {
    if (!props.onRestore) return;
    setBusy(event.id);
    try { await props.onRestore(event); } finally { setBusy(null); }
  };
  const setPublic = async (event: CloudCommunityEvent, isPublic: boolean) => {
    setBusy(event.id);
    try { await props.onSetPublic(event, isPublic); } finally { setBusy(null); }
  };
  const pick = (event: CloudCommunityEvent) => setPickedId(event.id === pickedId ? null : event.id);
  const placeIcon = (event: CloudCommunityEvent) => event.location_type === "online" ? <Video size={14} aria-hidden="true" /> : <MapPin size={14} aria-hidden="true" />;
  const tags = (event: CloudCommunityEvent) => (
    <>
      {isCancelled(event) ? <span className={cx("evtag bad")}>Cancelled</span> : null}
      {eventRepeatWord(event) ? <span className={cx("evtag")}><Repeat size={11} aria-hidden="true" />{capital(eventRepeatWord(event)!)}</span> : null}
      {event.pod_name ? <span className={cx("evtag pod")}>{event.pod_name}</span> : null}
      {props.canManage && event.visibility === "public" && !event.pod_channel_id && !isPast(event) && !isCancelled(event) ? <span className={cx("evtag pub")}>On the public page</span> : null}
    </>
  );
  const joinLabel = (event: CloudCommunityEvent) => featuredEventLabel(event, props.now).live ? "Join now" : "Join when it starts";

  // The event you picked.
  const pickedTime = picked ? props.timeLabel(picked) : null;
  const pickedCancelled = picked ? isCancelled(picked) : false;
  const pickedCanCancelSingleDate = Boolean(picked && isSeries(picked) && !picked.pod_channel_id);
  const trimmedCancelNote = cancelNote.trim() || undefined;
  const detail = picked && pickedTime ? (
    <div className={cx("evp")}>
      <button type="button" className={cx("evp-x")} aria-label="Close" onClick={() => setPickedId(null)}><X size={16} strokeWidth={1.8} aria-hidden="true" /></button>
      <header>
        <span className={cx("lab")}>
          {pickedCancelled
            ? picked.cancellation_scope === "occurrence"
              ? "This date is cancelled"
              : "Cancelled"
            : isPast(picked)
              ? "Past"
              : eventSoonWord(picked.starts_at, props.now)}
        </span>
        <h2>{picked.title}</h2>
        <p className={cx("evp-when")}>{eventDayWord(picked.starts_at, props.now)} · {yours(pickedTime.primary)}</p>
        {pickedTime.secondary ? <p className={cx("evp-also")}>{pickedTime.secondary}</p> : null}
        <div className={cx("evp-tags")}>{tags(picked)}</div>
      </header>
      {pickedCancelled ? (
        <PanelPart label="Status">
          <p className={cx("evp-say")}>
            {picked.cancellation_scope === "occurrence"
              ? "Just this date is cancelled. Future dates in this series are still on."
              : "This event has been cancelled."}
          </p>
          {picked.cancellation_note ? <p className={cx("evp-say")} style={{ marginTop: 8 }}>{picked.cancellation_note}</p> : null}
        </PanelPart>
      ) : null}
      {eventPlaceWord(picked) ? (
        <PanelPart label="Where"><div className={cx("ln")}>{placeIcon(picked)}<span className={cx("t")}>{eventPlaceWord(picked)}</span></div></PanelPart>
      ) : null}
      {picked.description_md ? (
        <PanelPart label="What to know"><p className={cx("evp-say")}>{picked.description_md}</p></PanelPart>
      ) : null}
      <PanelPart label="Who sees it">
        <div className={cx("ln")}><span className={cx("t")}>{picked.pod_name ? `Only people in ${picked.pod_name}` : `Everyone in ${props.communityName ?? "the community"}`}</span></div>
        {props.canManage && !picked.pod_channel_id && !isPast(picked) && !pickedCancelled ? (
          <div className={cx("evswitch")}>
            <span>On the public page<small>Visitors see the name, day and place. The link to join stays with members.</small></span>
            <button type="button" role="switch" aria-checked={picked.visibility === "public"} aria-label="Show on the public page" disabled={busy === picked.id}
              className={cx("evsw", picked.visibility === "public" && "on")} onClick={() => void setPublic(picked, picked.visibility !== "public")}><i /></button>
          </div>
        ) : null}
      </PanelPart>
      {!pickedCancelled &&
      props.communityId &&
      props.ensureSession &&
      Number.isFinite(Date.parse(picked.starts_at)) ? (
        <KitCallMemoryPanel
          communityId={props.communityId}
          eventId={picked.parent_event_id}
          occurrenceStartsAt={Date.parse(picked.starts_at)}
          isPodCall={Boolean(picked.pod_channel_id)}
          isFuture={Date.parse(picked.starts_at) > props.now && !isPast(picked)}
          isPolynetRoom={picked.call_room_provider === "polynet"}
          session={props.session ?? null}
          ensureSession={props.ensureSession}
        />
      ) : null}
      {pickedCancelled ? (
        props.canManage && props.onRestore ? (
          <div className={cx("evp-foot")}>
            <button type="button" className={cx("btn")} disabled={busy === picked.id} onClick={() => void restore(picked)}>
              {busy === picked.id
                ? "Restoring…"
                : picked.cancellation_scope === "occurrence"
                  ? "Restore this date"
                  : "Restore event"}
            </button>
          </div>
        ) : null
      ) : !isPast(picked) ? (
        <div className={cx("evp-foot")}>
          {picked.call_room_provider === "polynet" && props.communityId ? (
            <>
              <button
                type="button"
                className={cx("btn go")}
                disabled={pickedRoomStatus !== null && !pickedRoomStatus.can_join_now}
                onClick={() =>
                  setActiveCallRoom({
                    eventId: picked.parent_event_id,
                    occurrenceStartsAt: Date.parse(picked.starts_at),
                    title: picked.title,
                    podChannelId: picked.pod_channel_id ?? null,
                  })
                }
              >
                {pickedRoomStatus?.status === "live"
                  ? `Join room (${pickedRoomStatus.attendee_count} joined)`
                  : pickedRoomStatus?.join_blocked_reason === "too_early"
                    ? "Room opens 15m before start"
                    : "Join Polynet Room"}
              </button>
              {pickedRoomStatus?.status === "transcribing" ? (
                <span className={cx("evp-note")}>Call ended — building recap &amp; Knowledge notes…</span>
              ) : null}
            </>
          ) : picked.url ? (
            <a className={cx("btn go")} href={picked.url} target="_blank" rel="noreferrer">{joinLabel(picked)}</a>
          ) : null}
          <a className={cx(picked.url || picked.call_room_provider === "polynet" ? "btn" : "btn go")} href={props.calendarUrl(picked)} target="_blank" rel="noreferrer"><CalendarPlus size={15} aria-hidden="true" />Add to calendar</a>
          {props.canManage ? (
            asking ? (
              <div className={cx("evp-ask")} role="group" aria-label={`Cancel ${picked.title}`}>
                <span>
                  {pickedCanCancelSingleDate
                    ? "Cancel just this date, or every date?"
                    : isSeries(picked)
                      ? "Cancel every date of this event?"
                      : "Cancel this event?"}
                </span>
                {!picked.pod_channel_id ? (
                  <input
                    type="text"
                    className={cx("evnote-input")}
                    maxLength={280}
                    placeholder="Optional note for members (included in the email)"
                    aria-label="Optional cancellation note"
                    value={cancelNote}
                    onChange={(event) => setCancelNote(event.target.value)}
                  />
                ) : null}
                {pickedCanCancelSingleDate ? (
                  <>
                    <button
                      type="button"
                      className={cx("btn no")}
                      disabled={busy === picked.id}
                      onClick={() =>
                        void cancel(picked, {
                          scope: "occurrence",
                          occurrenceStartsAtIso: picked.starts_at,
                          note: trimmedCancelNote,
                        })
                      }
                    >
                      {busy === picked.id ? "Cancelling…" : "Cancel just this date"}
                    </button>
                    <div className={cx("two")}>
                      <button
                        type="button"
                        className={cx("btn no")}
                        disabled={busy === picked.id}
                        onClick={() => void cancel(picked, { scope: "series", note: trimmedCancelNote })}
                      >
                        {busy === picked.id ? "Cancelling…" : "Cancel every date"}
                      </button>
                      <button type="button" className={cx("btn")} onClick={() => { setAsking(false); setCancelNote(""); }}>Keep it</button>
                    </div>
                  </>
                ) : (
                  <div className={cx("two")}>
                    <button
                      type="button"
                      className={cx("btn no")}
                      disabled={busy === picked.id}
                      onClick={() =>
                        void cancel(
                          picked,
                          picked.pod_channel_id ? undefined : { scope: "series", note: trimmedCancelNote },
                        )
                      }
                    >
                      {busy === picked.id ? "Cancelling…" : "Yes, cancel it"}
                    </button>
                    <button type="button" className={cx("btn")} onClick={() => { setAsking(false); setCancelNote(""); }}>Keep it</button>
                  </div>
                )}
                {!picked.pod_channel_id ? (
                  <span className={cx("evp-note")}>Members will receive a cancellation email.</span>
                ) : null}
              </div>
            ) : (
              <div className={cx("two")}>
                <button type="button" className={cx("btn")} onClick={() => props.onEdit(picked)}>Edit</button>
                <button type="button" className={cx("btn no")} onClick={() => setAsking(true)}>Cancel event</button>
              </div>
            )
          ) : null}
          <span className={cx("evp-note")}>A reminder email goes out the day before.</span>
        </div>
      ) : null}
    </div>
  ) : null;

  // Default right panel on desktop: a rolling 5-week (next 30 days) calendar.
  // Clicking any day inspects its events right below the grid without leaving
  // the calendar; clicking an event opens its full details in this same panel.
  const calendarPanel = (
    <EventsCalendarPanel
      events={calendarSource}
      now={props.now}
      loading={props.loading}
      canManage={props.canManage}
      formOpen={Boolean(props.form)}
      selectedDayKey={selectedDayKey}
      onSelectDay={setSelectedDayKey}
      onPickEvent={(id) => setPickedId(id)}
      onNewForDay={(dayKey) => props.onNew(dayKey)}
    />
  );

  // The right column holds the form while a host is adding or changing an
  // event, else the event picked, else the rolling 30-day calendar on desktop.
  // Narrower than 1024px there is no column, so only a form or picked event
  // takes the list's place, with a way back.
  const wide = useMinWidth(1024);
  const isPhone = usePhoneLayout();
  const activeSide = props.form ?? detail;
  const hasNarrowSide = !wide && Boolean(activeSide);
  const narrowBackRef = useRef<() => void>(() => setPickedId(null));
  narrowBackRef.current = () => {
    if (props.form && props.onCloseForm) {
      props.onCloseForm();
      return;
    }
    setPickedId(null);
  };
  useEffect(() => {
    if (!hasNarrowSide) return;
    return registerMobilePageBack(() => narrowBackRef.current());
  }, [hasNarrowSide]);
  const railContent = activeSide ?? calendarPanel;
  const railLabel = props.form ? "Event" : detail ? "This event" : "Next 30 days";
  const rail = (
    <KitApp view="events" host={props.canManage} part="rail" className="kit-page-rail">
      <Rail index={4} label={railLabel}>{railContent}</Rail>
    </KitApp>
  );
  if (!wide && activeSide) {
    return (
      <KitApp view="events" host={props.canManage} part="flow">
        <div className={cx("page")} style={{ padding: 0, overflow: "visible" }}>
          {props.form || isPhone ? null : <button type="button" className={cx("btn sm txt")} style={{ marginLeft: -10 }} onClick={() => setPickedId(null)}><Icon name="back" />Events</button>}
          <div className={cx("evlayer")}>{activeSide}</div>
        </div>
      </KitApp>
    );
  }

  const row = (event: CloudCommunityEvent, past: boolean, cancelled = false) => {
    const block = eventDateBlock(event.starts_at, past);
    const dim = props.editingId === event.parent_event_id;
    const summary = cancelled
      ? [eventDayWord(event.starts_at, props.now), eventClock(event.starts_at), event.cancellation_note || eventPlaceWord(event)].filter(Boolean).join(" · ")
      : [past ? null : eventDayWord(event.starts_at, props.now), eventClock(event.starts_at), eventPlaceWord(event)].filter(Boolean).join(" · ");
    return (
      <button key={event.id} type="button" className={cx("evrow", pickedId === event.id && "on", dim && "evdim", cancelled && "evcancelled")} id={`community-event-${event.id}`} aria-pressed={pickedId === event.id} onClick={() => pick(event)}>
        <span className={cx(past || cancelled ? "evday sm past" : "evday sm")}><b>{block.number}</b><span>{block.word}</span></span>
        <span className={cx("evrow-t")}>
          <b>{event.title}{tags(event)}</b>
          <small title={props.timeLabel(event).secondary ?? undefined}>{summary}</small>
        </span>
        <ChevronRight size={15} strokeWidth={1.8} aria-hidden="true" className={cx("evrow-go")} />
      </button>
    );
  };
  const last = props.past[0] ?? null;
  const showPast = pastOpen || (upcoming.length === 0 && cancelledList.length === 0);
  const featuredBlock = featured ? eventDateBlock(featured.starts_at, false) : null;
  const earlierCancelled = featured ? earlierCancelledOccurrencesForEvent(featured, cancelledList) : [];
  const earlierCancelledPrimary = earlierCancelled[0] ?? null;
  const earlierCancelledText = (() => {
    if (earlierCancelled.length === 0) return "";
    const formatDay = (startsAtIso: string) => {
      const word = eventDayWord(startsAtIso, props.now);
      return /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/.test(word) ? `This ${word}` : word;
    };
    const days = earlierCancelled.map((item) => eventDayWord(item.starts_at, props.now));
    const firstDay = formatDay(earlierCancelled[0]!.starts_at);
    const lead =
      days.length === 1
        ? firstDay
        : days.length === 2
          ? `${firstDay} & ${days[1]}`
          : `${firstDay}, ${days[1]} (+${days.length - 2} more)`;
    const note = earlierCancelled.find((item) => item.cancellation_note?.trim())?.cancellation_note?.trim() ?? "";
    if (!note) return lead;
    return `${lead} — ${note}`;
  })();

  if (props.loading) {
    return (
      <>
        {props.skeleton ?? null}
        {wide ? props.renderRail(rail) : null}
      </>
    );
  }

  return (
    <>
      <KitApp view="events" host={props.canManage} part="flow">
        <div className={cx("page")} style={{ padding: 0, overflow: "visible" }}>
          <div className={cx("evtop")}>
            <div>
              <p className={cx("evlead")}>
                {upcoming.length
                  ? `${upcoming.length} coming up.`
                  : cancelledList.length
                    ? `${cancelledList.length} cancelled.`
                    : props.canManage
                      ? "Nothing is planned yet."
                      : "Nothing is planned right now."}
              </p>
              <p className={cx("sub")} style={{ margin: "4px 0 0" }}>
                {upcoming.length || cancelledList.length
                  ? "Times are in your time zone."
                  : props.canManage
                    ? "Add the first one and members get an email the day before."
                    : "You'll get an email the day before the next one."}
              </p>
            </div>
            {/* One form at a time: a second would replace what is being saved. */}
            {props.canManage ? <button type="button" className={cx(props.form ? "btn" : "btn go")} disabled={Boolean(props.form)} onClick={() => props.onNew(null)}><Plus size={14} aria-hidden="true" />Add an event</button> : null}
          </div>

          {featured && label && featuredBlock ? (
            <>
              <span className={cx("lab")} style={{ display: "block", marginTop: 28 }}>Next</span>
              <div className={cx("evnext", pickedId === featured.id && "on", props.editingId === featured.parent_event_id && "evdim")} id={`community-event-${featured.id}`}>
                <span className={cx("evday")}><b>{featuredBlock.number}</b><span>{featuredBlock.word}</span></span>
                <div>
                  {label.live ? <span className={cx("livepill")}><i />{label.text}</span> : <span className={cx("evsoon")}><i />{eventSoonWord(featured.starts_at, props.now)}</span>}
                  <h2>{featured.title}{tags(featured)}</h2>
                  <p className={cx("evnext-when")} title={props.timeLabel(featured).secondary ?? undefined}>{eventDayWord(featured.starts_at, props.now)} · {yours(props.timeLabel(featured).primary)}</p>
                  {eventPlaceWord(featured) ? <p className={cx("evnext-where")}>{placeIcon(featured)}{eventPlaceWord(featured)}</p> : null}
                  {earlierCancelledPrimary ? (
                    <button
                      type="button"
                      className={cx("evnext-cancelled")}
                      onClick={() => pick(earlierCancelledPrimary)}
                    >
                      <span className={cx("evtag bad")}>Cancelled</span>
                      <span>{earlierCancelledText}</span>
                    </button>
                  ) : null}
                  {featured.description_md ? <p className={cx("evnext-say")}>{featured.description_md}</p> : null}
                  <div className={cx("evnext-acts")}>
                    {featured.call_room_provider === "polynet" && props.communityId ? (
                      <button
                        type="button"
                        className={cx("btn go")}
                        onClick={() =>
                          setActiveCallRoom({
                            eventId: featured.parent_event_id,
                            occurrenceStartsAt: Date.parse(featured.starts_at),
                            title: featured.title,
                            podChannelId: featured.pod_channel_id ?? null,
                          })
                        }
                      >
                        {label.live ? "Join Polynet Room" : "Open room"}
                      </button>
                    ) : featured.url ? (
                      <a className={cx("btn go")} href={featured.url} target="_blank" rel="noreferrer">{label.live ? "Join now" : "Join when it starts"}</a>
                    ) : null}
                    <a className={cx(featured.url || featured.call_room_provider === "polynet" ? "btn" : "btn go")} href={props.calendarUrl(featured)} target="_blank" rel="noreferrer"><CalendarPlus size={15} aria-hidden="true" />Add to calendar</a>
                    <Btn onClick={() => pick(featured)}>Details</Btn>
                  </div>
                </div>
              </div>
            </>
          ) : last && !props.canManage && cancelledList.length === 0 ? (
            // Nothing coming for a member: the page still says something true.
            <div className={cx("evquiet")}>
              <h3>Last time: {last.title}</h3>
              <p>{[new Date(last.starts_at).toLocaleDateString("en-US", { month: "short", day: "numeric" }), eventPlaceWord(last)].filter(Boolean).join(" · ")}</p>
            </div>
          ) : null}

          {props.comingUp.length ? (
            <>
              <span className={cx("evsect")}><span className={cx("lab")}>Later</span><em>{props.comingUp.length}</em></span>
              <div className={cx("evrows")}>{props.comingUp.map((event) => row(event, false))}</div>
            </>
          ) : null}

          {cancelledList.length ? (
            <>
              <span className={cx("evsect")}><span className={cx("lab")}>Cancelled</span><em>{cancelledList.length}</em></span>
              <div className={cx("evrows")}>{cancelledList.map((event) => row(event, false, true))}</div>
            </>
          ) : null}

          {props.past.length ? (
            <>
              <span className={cx("evsect")}>
                <span className={cx("lab")}>Past</span><em>{props.past.length}</em>
                {upcoming.length || cancelledList.length ? (
                  <button type="button" className={cx("evmore")} aria-expanded={showPast} onClick={() => setPastOpen(!pastOpen)}>{showPast ? "Hide" : "Show"}<ChevronDown size={14} aria-hidden="true" style={showPast ? { transform: "rotate(180deg)" } : undefined} /></button>
                ) : null}
              </span>
              {showPast ? <div className={cx("evrows")}>{props.past.map((event) => row(event, true))}</div> : null}
            </>
          ) : null}
        </div>
      </KitApp>
      {wide && rail ? props.renderRail(rail) : null}
      {activeCallRoom && props.communityId ? (
        <Suspense fallback={null}>
          <KitCallRoomModal
            communityId={props.communityId}
            eventId={activeCallRoom.eventId}
            occurrenceStartsAt={activeCallRoom.occurrenceStartsAt}
            title={activeCallRoom.title}
            podChannelId={activeCallRoom.podChannelId ?? null}
            communityName={props.communityName}
            session={props.session ?? null}
            ensureSession={props.ensureSession}
            onClose={() => setActiveCallRoom(null)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
