import { useCallback, useEffect, useRef, useState } from "react";

import { resolveAuthPresentationIdentity, type AuthSessionLike } from "../../../../shared/authSession";
import {
  approveCommunityHandbook,
  fetchCommunityHandbook,
  requestCommunityHandbookDraft,
  saveCommunityHandbookDraft,
} from "../../../../shared/cloudCommunityHandbookGateway";
import { handbookEditorText, type CommunityHandbookManagerView } from "../../../../shared/communityHandbookEditorState";
import { resolveUsableSession, type EnsureSessionFn } from "../../../../shared/ensureUsableSession";

const DRAFT_POLL_MS = 3_000;

// Studio's handbook editor state: loads when the agent pane opens for a
// community, keeps the founder's unsaved text, and follows a running draft.
export function useWebCommunityHandbookController<SessionT>(params: {
  communityId: string | null;
  session: SessionT | null;
  ensureSession: EnsureSessionFn<SessionT>;
  enabled: boolean;
}) {
  const [view, setView] = useState<CommunityHandbookManagerView | null>(null);
  const [text, setText] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<null | "loading" | "saving" | "approving" | "drafting">(null);
  const [error, setError] = useState<string | null>(null);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const sessionRef = useRef(params.session);
  sessionRef.current = params.session;
  const scopeGenRef = useRef(0);
  const sessionIdentity = resolveAuthPresentationIdentity(params.session as AuthSessionLike);

  const run = useCallback(async (
    kind: NonNullable<typeof busy>,
    action: (session: SessionT, communityId: string) => Promise<CommunityHandbookManagerView>,
    options: { replaceText: boolean },
  ): Promise<boolean> => {
    const communityId = params.communityId;
    if (!communityId || !sessionIdentity) return false;
    const gen = scopeGenRef.current;
    const session = await resolveUsableSession(sessionRef.current, params.ensureSession);
    if (scopeGenRef.current !== gen) return false;
    if (!session) {
      setError("Sign in again to edit the handbook.");
      return false;
    }
    setBusy(kind);
    setError(null);
    try {
      const next = await action(session, communityId);
      if (scopeGenRef.current !== gen) return false;
      setView(next);
      if (options.replaceText) {
        setText(handbookEditorText(next));
        setDirty(false);
      }
      return true;
    } catch {
      if (scopeGenRef.current !== gen) return false;
      setError(kind === "loading" ? "Couldn't load the handbook." : "That didn't save. Try again.");
      return false;
    } finally {
      if (scopeGenRef.current === gen) setBusy(null);
    }
  }, [params.communityId, params.ensureSession, sessionIdentity]);

  // Load on open and when the community or signed-in actor changes.
  useEffect(() => {
    scopeGenRef.current += 1;
    setView(null);
    setText("");
    setDirty(false);
    setBusy(null);
    setError(null);
    if (!params.enabled || !params.communityId || !sessionIdentity) {
      return () => {
        scopeGenRef.current += 1;
      };
    }
    void run("loading", (session, communityId) => fetchCommunityHandbook({ session, communityId }), { replaceText: true });
    return () => {
      scopeGenRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.enabled, params.communityId, sessionIdentity]);

  // While the agent drafts, check back until it finishes; the new draft
  // replaces the text only if the founder hasn't started editing.
  useEffect(() => {
    if (!params.enabled || !params.communityId || !sessionIdentity || view?.draft_status !== "drafting") return;
    let cancelled = false;
    const communityId = params.communityId;
    const gen = scopeGenRef.current;
    const timer = setTimeout(async () => {
      if (cancelled || scopeGenRef.current !== gen) return;
      const session = await resolveUsableSession(sessionRef.current, params.ensureSession);
      if (cancelled || scopeGenRef.current !== gen || !session) return;
      try {
        const next = await fetchCommunityHandbook({ session, communityId });
        if (cancelled || scopeGenRef.current !== gen) return;
        setView(next);
        if (next.draft_status !== "drafting" && !dirtyRef.current) setText(handbookEditorText(next));
      } catch {
        if (cancelled || scopeGenRef.current !== gen) return;
        // Try again on the next tick.
        setView((current) => (current ? { ...current } : current));
      }
    }, DRAFT_POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [params.enabled, params.communityId, params.ensureSession, sessionIdentity, view]);

  return {
    view,
    text,
    dirty,
    busy,
    error,
    setText: (next: string) => {
      setText(next);
      setDirty(true);
    },
    save: () => run("saving", (session, communityId) => saveCommunityHandbookDraft({ session, communityId, text }), { replaceText: true }),
    approve: () => run("approving", (session, communityId) => approveCommunityHandbook({ session, communityId, text }), { replaceText: true }),
    // The founder chose a draft over their edits; keep them only if the request fails.
    requestDraft: () => run("drafting", (session, communityId) => requestCommunityHandbookDraft({ session, communityId }), { replaceText: false })
      .then((ok) => { if (ok) setDirty(false); }),
  };
}
