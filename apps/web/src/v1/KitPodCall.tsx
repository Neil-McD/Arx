// Pod calls (docs/specs/pods-v0.md, slice 3a): the pod's next call in its
// right column, with its link; hosts schedule or cancel it. (No "I'm going":
// Neil, Nov 14, not needed yet.)
// A pod call is an event only the pod can see.
import { lazy, Suspense, useState } from "react";
import { cancelCloudCommunityEvent, saveCloudCommunityEvent } from "../../../../shared/cloudCommunityEventsGateway";
import type { CloudPodDetail } from "../../../../shared/cloudCommunityPodsGateway";
import { formatMomentWhen } from "../../../../shared/communityHomeMoments";
import { announceCommunityEventsChanged } from "../../../../shared/communityEventsChanged";
import { askInApp } from "../../../../shared/inAppConfirm";
import { resilientImport } from "../lib/resilientLazy";
import { Btn, cx } from "./kit";
import { PanelAction, PanelLine, PanelNext, PanelPart } from "./KitPanel";

const KitCallRoomModal = lazy(() =>
  resilientImport(() => import("./KitCallRoomModal")).then((module) => ({
    default: module.KitCallRoomModal,
  })),
);

type Repeat = "none" | "weekly" | "monthly";
const REPEAT_WORD: Record<string, string> = { daily: "Every day", weekly: "Every week", monthly: "Every month" };

export function podRhythmText(rhythm: { recurrence_frequency: string; next_starts_at: string } | null): string | null {
  if (!rhythm) return null;
  const when = formatMomentWhen(rhythm.next_starts_at);
  const repeats = REPEAT_WORD[rhythm.recurrence_frequency];
  return repeats ? `Meets ${repeats.toLowerCase()} · next ${when}` : `Next call ${when}`;
}

export async function confirmAndCancelPodCall(input: {
  session: unknown;
  call: { event_id: string; title: string };
}): Promise<"dismissed" | "canceled"> {
  if (!(await askInApp({
    message: `Cancel "${input.call.title}"? Members will no longer see it on the schedule.`,
    yes: "Cancel call",
    no: "Keep call",
    danger: true,
  }))) return "dismissed";
  await cancelCloudCommunityEvent({ session: input.session, eventId: input.call.event_id });
  return "canceled";
}

export function KitPodCall(props: { session: unknown; communityId: string; pod: CloudPodDetail; onChanged: () => void }) {
  const { pod } = props;
  const call = pod.next_call;
  const [busy, setBusy] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [roomOpen, setRoomOpen] = useState(false);
  const [draft, setDraft] = useState<{
    title: string;
    when: string;
    repeat: Repeat;
    roomProvider: "polynet" | "external";
    url: string;
  }>({ title: "", when: "", repeat: "weekly", roomProvider: "polynet", url: "" });
  const [error, setError] = useState<string | null>(null);

  const schedule = async () => {
    const startsAt = new Date(draft.when);
    if (busy) return;
    if (!draft.when || Number.isNaN(startsAt.getTime()) || startsAt.getTime() < Date.now()) { setError("Pick a day and time in the future."); return; }
    const url = draft.url.trim();
    const usePolynetRoom = draft.roomProvider === "polynet";
    setBusy(true);
    setError(null);
    try {
      await saveCloudCommunityEvent({
        session: props.session, eventId: null,
        payload: {
          community_id: props.communityId, pod_channel_id: pod.channel_id,
          title: draft.title.trim() || `${pod.name} call`,
          starts_at: startsAt.toISOString(),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          recurrence_frequency: draft.repeat, recurrence_interval: 1,
          location_type: usePolynetRoom || url ? "online" : "tbd",
          call_room_provider: usePolynetRoom ? "polynet" : "external",
          url: usePolynetRoom ? null : url || null,
        },
      });
      setScheduling(false);
      setDraft({ title: "", when: "", repeat: "weekly", roomProvider: "polynet", url: "" });
      props.onChanged(); announceCommunityEventsChanged();
    } catch (failure) {
      const msg = String((failure as Error)?.message ?? "");
      if (msg.includes("call_room_plan_required")) {
        setError("Built-in Pod Rooms require the Guide or Chief of Staff plan. Switch to External link to use Zoom or Meet.");
      } else {
        setError(msg.includes("url") ? "That link doesn't look right." : "Couldn't schedule it. Try again.");
      }
    } finally { setBusy(false); }
  };

  const cancel = async () => {
    if (!call || busy) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await confirmAndCancelPodCall({ session: props.session, call });
      if (outcome === "canceled") {
        props.onChanged();
        announceCommunityEventsChanged();
      }
    } catch { setError("Couldn't cancel the call. Try again."); } finally { setBusy(false); }
  };

  // No call and nobody here to plan one: the part is not drawn.
  if (!call && !pod.can_manage) return null;
  if (call) {
    const isPolynetRoom = call.call_room_provider === "polynet";
    return (
      <>
        <PanelPart label="Next call" fact={REPEAT_WORD[call.recurrence_frequency]?.toLowerCase() ?? null}
          action={pod.can_manage ? <PanelAction disabled={busy} onClick={() => void cancel()}>Cancel call</PanelAction> : null}>
          <PanelNext title={formatMomentWhen(call.starts_at)} sub={call.title}
            action={
              isPolynetRoom ? (
                <button type="button" className={cx("btn go")} onClick={() => setRoomOpen(true)}>
                  Join room
                </button>
              ) : call.url ? (
                <a className={cx("btn go")} href={call.url} target="_blank" rel="noreferrer noopener">Join</a>
              ) : null
            } />
          {error ? <p className={cx("bad")} role="alert">{error}</p> : null}
        </PanelPart>
        {roomOpen && isPolynetRoom ? (
          <Suspense fallback={null}>
            <KitCallRoomModal
              communityId={props.communityId}
              eventId={call.event_id}
              occurrenceStartsAt={Date.parse(call.starts_at)}
              title={call.title}
              session={props.session}
              onClose={() => setRoomOpen(false)}
            />
          </Suspense>
        ) : null}
      </>
    );
  }
  return (
    <PanelPart label="Next call" action={scheduling ? null : <PanelAction onClick={() => { setError(null); setScheduling(true); }}>Schedule a call</PanelAction>}>
      {scheduling ? (
        <div className={cx("podform")} style={{ marginTop: 0 }}>
          <input value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} placeholder={`${pod.name} call`} aria-label="Call title" maxLength={80} />
          <input type="datetime-local" value={draft.when} onChange={(event) => setDraft({ ...draft, when: event.target.value })} aria-label="Day and time" />
          <label className={cx("podform-seats")}>
            Repeats
            <select value={draft.repeat} onChange={(event) => setDraft({ ...draft, repeat: event.target.value as Repeat })} aria-label="Repeats">
              <option value="weekly">Every week</option>
              <option value="monthly">Every month</option>
              <option value="none">Just once</option>
            </select>
          </label>
          <label className={cx("podform-seats")}>
            Where
            <select
              value={draft.roomProvider}
              onChange={(event) => setDraft({ ...draft, roomProvider: event.target.value as "polynet" | "external" })}
              aria-label="Call room"
            >
              <option value="polynet">Polynet Pod Room</option>
              <option value="external">External link (Zoom, Meet…)</option>
            </select>
          </label>
          {draft.roomProvider === "external" ? (
            <input value={draft.url} onChange={(event) => setDraft({ ...draft, url: event.target.value })} placeholder="Call link (Zoom, Meet…)" aria-label="Call link" inputMode="url" />
          ) : null}
          {error ? <p className={cx("bad")} role="alert">{error}</p> : null}
          <div className={cx("acts")}>
            <Btn go small disabled={busy} onClick={() => void schedule()}>{busy ? "Saving…" : "Schedule"}</Btn>
            <Btn txt small onClick={() => { setScheduling(false); setError(null); }}>Cancel</Btn>
          </div>
        </div>
      ) : <PanelLine dim>No call planned</PanelLine>}
    </PanelPart>
  );
}
