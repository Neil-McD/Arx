import { useEffect, useRef, useState } from "react";
import RealtimeKitClient from "@cloudflare/realtimekit";
import { RtkMeeting } from "@cloudflare/realtimekit-react-ui";
import { Lock, Sparkles, X } from "lucide-react";
import { joinCloudEventCallRoom } from "../../../../shared/cloudCommunityCallRoomsGateway";
import { resolveUsableSession, type EnsureSessionFn } from "../../../../shared/ensureUsableSession";
import type { CloudJoinEventCallRoomResult } from "../../../../shared/polynetCallRoom";
import { Btn } from "./kit";
import "./KitCallRoomModal.css";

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

export function KitCallRoomModal<SessionT>(props: {
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
  title: string;
  session: SessionT | null;
  ensureSession?: EnsureSessionFn<SessionT>;
  onClose: () => void;
}) {
  const [meeting, setMeeting] = useState<Awaited<ReturnType<typeof RealtimeKitClient.init>> | null>(
    null,
  );
  const [meta, setMeta] = useState<CloudJoinEventCallRoomResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(true);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;

  useEffect(() => {
    let cancelled = false;
    let clientInstance: Awaited<ReturnType<typeof RealtimeKitClient.init>> | null = null;

    const handleRoomLeft = () => {
      if (!cancelled) onCloseRef.current();
    };

    void (async () => {
      setConnecting(true);
      setError(null);
      try {
        const usable = props.ensureSession
          ? await resolveUsableSession(props.session, props.ensureSession)
          : props.session;
        if (!usable) {
          throw new Error("auth_required");
        }
        const joined = await joinCloudEventCallRoom({
          session: usable,
          communityId: props.communityId,
          eventId: props.eventId,
          occurrenceStartsAt: props.occurrenceStartsAt,
        });
        if (cancelled) return;
        setMeta(joined);

        const instance = await RealtimeKitClient.init({
          authToken: joined.auth_token,
          defaults: { audio: true, video: true },
        });
        if (cancelled) {
          void instance.leave().catch(() => {});
          return;
        }
        clientInstance = instance;
        instance.self.on("roomLeft", handleRoomLeft);
        setMeeting(instance);
      } catch (err) {
        if (!cancelled) {
          setError(friendlyJoinError(err));
        }
      } finally {
        if (!cancelled) setConnecting(false);
      }
    })();

    return () => {
      cancelled = true;
      if (clientInstance) {
        try {
          clientInstance.self.off("roomLeft", handleRoomLeft);
        } catch {
          // ignore listener cleanup errors
        }
        void clientInstance.leave().catch(() => {});
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.communityId, props.eventId, props.occurrenceStartsAt]);

  const handleLeaveClick = () => {
    if (meeting) {
      void meeting.leave().catch(() => {});
    }
    props.onClose();
  };

  return (
    <div className="kit-callroom-backdrop" role="dialog" aria-modal="true" aria-label={meta?.title ?? props.title}>
      <div className="kit-callroom-bar">
        <div className="kit-callroom-bar-left">
          <span className="kit-callroom-title">{meta?.title ?? props.title}</span>
          {meta?.transcribe_on_end ? (
            <span className="kit-callroom-pill">
              <Sparkles size={11} aria-hidden="true" />
              Recap & notes auto-saved after call
            </span>
          ) : null}
          {meta?.call_visibility === "hosts_only" ? (
            <span className="kit-callroom-pill private">
              <Lock size={11} aria-hidden="true" />
              Hosts only
            </span>
          ) : null}
        </div>
        <Btn small onClick={handleLeaveClick}>
          <X size={13} aria-hidden="true" />
          Leave
        </Btn>
      </div>

      <div className="kit-callroom-stage">
        {connecting ? (
          <div className="kit-callroom-center">
            <h3>Joining room…</h3>
            <p>Setting up your camera, microphone, and Polynet room connection.</p>
          </div>
        ) : error ? (
          <div className="kit-callroom-center">
            <h3>Can&apos;t join right now</h3>
            <p>{error}</p>
            <Btn onClick={props.onClose}>Back to event</Btn>
          </div>
        ) : meeting ? (
          <RtkMeeting meeting={meeting} mode="fill" showSetupScreen />
        ) : null}
      </div>
    </div>
  );
}
