// First-party PolyNet Call Room Handoff (/c/:slug/call#handoff=pch_...):
// Redeems a 60-second single-use participant handoff token issued by
// POST /apps/v1/member/events/:id/call_room_join and launches the existing
// RealtimeKit room directly with participant-only credentials (is_host: false).
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { bootstrapSessionDetailed, type AuthSession } from "../auth";
import {
  redeemCloudConnectedAppCallHandoff,
  type CloudConnectedAppCallHandoffResult,
} from "../../../../shared/cloudCommunityCallRoomsGateway";
import { stripShellVariantFromPathname } from "../../../../shared/webAppRouteState";
import { resilientImport } from "../lib/resilientLazy";
import "./WebCommunityLandingPage.css";

const HANDOFF_STORAGE_KEY = "polynet.call_handoff.pending.v1";

const KitCallRoomModal = lazy(() =>
  resilientImport(() => import("../v1/KitCallRoomModal")).then((module) => ({
    default: module.KitCallRoomModal,
  })),
);

export function extractConnectedAppCallHandoffSlug(pathname: string): string | null {
  const stripped = stripShellVariantFromPathname(pathname || "/").replace(/\/+$/, "") || "/";
  const match = /^\/c\/([^/]+)\/call$/i.exec(stripped);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

export function isConnectedAppCallHandoffPathname(pathname: string): boolean {
  return extractConnectedAppCallHandoffSlug(pathname) !== null;
}

function consumeHandoffTokenFromHash(slug: string): string | null {
  const rawHash = (window.location.hash || "").replace(/^#/, "");
  const params = new URLSearchParams(rawHash);
  const fromHash = String(params.get("handoff") ?? "").trim();
  if (fromHash) {
    // Immediately scrub the sensitive one-time handoff token from browser history.
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    return fromHash;
  }
  try {
    const rawStored = window.sessionStorage.getItem(HANDOFF_STORAGE_KEY);
    if (!rawStored) return null;
    window.sessionStorage.removeItem(HANDOFF_STORAGE_KEY);
    const parsed = JSON.parse(rawStored) as { slug?: string; token?: string; savedAt?: number };
    if (
      parsed &&
      parsed.slug === slug &&
      typeof parsed.token === "string" &&
      typeof parsed.savedAt === "number" &&
      Date.now() - parsed.savedAt < 90_000
    ) {
      return parsed.token;
    }
  } catch {
    // Ignore storage errors.
  }
  return null;
}

function handoffErrorCopy(message: string): { title: string; body: string } {
  const msg = message.toLowerCase();
  if (msg.includes("expired") || msg.includes("redeemed") || msg.includes("invalid")) {
    return {
      title: "This call link has expired",
      body: "Call join links last 60 seconds and work once. Go back to the app and click Join Call again.",
    };
  }
  if (msg.includes("too_early")) {
    return {
      title: "This call hasn't opened yet",
      body: "Rooms open shortly before the scheduled start time. Try again closer to the call.",
    };
  }
  if (msg.includes("ended")) {
    return {
      title: "This call has ended",
      body: "Check the community Knowledge page for the call summary and replay.",
    };
  }
  if (msg.includes("room_full")) {
    return {
      title: "This call room is full",
      body: "The room has reached its current participant limit.",
    };
  }
  return {
    title: "Couldn't join the call room",
    body: "Make sure you're signed into the same Polynet account you used in the app, then try joining again.",
  };
}

export function WebConnectedAppCallHandoffPage() {
  const slug = useMemo(() => extractConnectedAppCallHandoffSlug(window.location.pathname) ?? "", []);
  const tokenRef = useRef<string | null>(null);
  if (tokenRef.current === null && slug) {
    tokenRef.current = consumeHandoffTokenFromHash(slug) ?? "";
  }

  const [session, setSession] = useState<AuthSession | null>(null);
  const [joined, setJoined] = useState<CloudConnectedAppCallHandoffResult | null>(null);
  const [error, setError] = useState<{ title: string; body: string } | null>(null);
  const redeemedOnceRef = useRef(false);

  useEffect(() => {
    const token = tokenRef.current;
    if (!slug || !token) {
      setError({
        title: "Missing call handoff link",
        body: "Return to your community app and select Join Call to generate a fresh 60-second link.",
      });
      return;
    }
    let cancelled = false;
    void bootstrapSessionDetailed()
      .then((result) => {
        if (cancelled) return;
        if (!result.session) {
          try {
            window.sessionStorage.setItem(
              HANDOFF_STORAGE_KEY,
              JSON.stringify({ slug, token, savedAt: Date.now() }),
            );
          } catch {
            // Ignore storage failures.
          }
          window.location.replace(`/login?returnTo=${encodeURIComponent(`/c/${slug}/call`)}`);
          return;
        }
        setSession(result.session);
      })
      .catch(() => {
        if (!cancelled) {
          setError({
            title: "Couldn't verify your Polynet session",
            body: "Refresh or go back to the app and try joining again.",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [slug]);

  useEffect(() => {
    const token = tokenRef.current;
    if (!session || !slug || !token || redeemedOnceRef.current) return;
    redeemedOnceRef.current = true;
    let cancelled = false;
    void redeemCloudConnectedAppCallHandoff({
      session,
      communitySlug: slug,
      handoffToken: token,
    })
      .then((result) => {
        if (cancelled) return;
        setJoined(result);
        document.title = `${result.title} · Polynet Call`;
      })
      .catch((err) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : String(err ?? "");
        setError(handoffErrorCopy(message));
      });
    return () => {
      cancelled = true;
    };
  }, [session, slug]);

  if (joined && session) {
    return (
      <Suspense fallback={null}>
        <KitCallRoomModal
          communityId={joined.community_id}
          eventId={joined.event_id}
          occurrenceStartsAt={joined.occurrence_starts_at_ms}
          title={joined.title}
          session={session}
          preloadedJoin={joined}
          onClose={() => {
            window.location.assign(`/c/${encodeURIComponent(slug)}`);
          }}
        />
      </Suspense>
    );
  }

  return (
    <div className="cl-page">
      <header className="cl-top">
        <a href={slug ? `/c/${encodeURIComponent(slug)}` : "/"} className="cl-brand">
          Polynet
        </a>
      </header>
      <main style={{ maxWidth: 440, margin: "64px auto 48px", padding: "0 20px" }}>
        {error ? (
          <div className="cl-card">
            <h1 className="cl-card-title">{error.title}</h1>
            <p className="cl-card-note">{error.body}</p>
            <a className="cl-secondary" href={slug ? `/c/${encodeURIComponent(slug)}` : "/"}>
              Open community
            </a>
          </div>
        ) : (
          <div className="cl-card">
            <h1 className="cl-card-title">
              <span className="cl-spin" aria-hidden="true" />
              Joining call room…
            </h1>
            <p className="cl-card-note">Verifying your participant seat in Polynet.</p>
          </div>
        )}
      </main>
    </div>
  );
}
