import { useCallback, useEffect, useRef, useState } from "react";

import { resolveAuthSubject } from "../../../../shared/authSession";
import {
  type AuthResumeState,
  claimCommunityCreation,
  consumeAuthResumeStateIfCurrent,
  isCurrentAuthResumeState,
  readAuthResumeState,
} from "../../../../shared/authResumeState";
import { routePendingAuthIntent } from "../../../../shared/authResumeRouter";
import type {
  CreateCommunityIntentDraft,
} from "../../../../shared/createCommunityIntent";
import type { AuthSession } from "../auth";

export function useWebPendingAuthIntentController(params: {
  session: AuthSession | null;
  canOpenCreateCommunity: boolean;
  isCreateModalOpen: boolean;
  openCreateCommunity: (
    draft: CreateCommunityIntentDraft | null,
  ) => void;
  routeTryPolynetFree: (
    session: AuthSession,
  ) => Promise<"entered" | "onboarding" | "unavailable" | "unauthenticated">;
}) {
  const resumeInFlightRef = useRef(false);
  const sessionRef = useRef(params.session);
  sessionRef.current = params.session;
  const subject = resolveAuthSubject(params.session);
  const [launch, setLaunch] = useState<AuthResumeState | null>(null);
  const opening = useRef<number | null>(null);

  // Sign-in precedes profile hydration. Keep the draft through the profile
  // form and consume only the request whose creation dialog actually opened.
  useEffect(() => {
    if (!launch) return;
    if (launch.subject !== subject || !isCurrentAuthResumeState(launch)) {
      if (launch.subject !== subject) consumeAuthResumeStateIfCurrent(launch);
      opening.current = null;
      setLaunch(null);
      return;
    }
    if (opening.current === launch.created_at_ms) {
      if (params.isCreateModalOpen) {
        consumeAuthResumeStateIfCurrent(launch);
        opening.current = null;
        setLaunch(null);
      }
      return;
    }
    if (!params.canOpenCreateCommunity || launch.intent.reason !== "create_community") return;
    opening.current = launch.created_at_ms;
    params.openCreateCommunity(launch.intent.payload.draft);
  }, [launch, subject, params.canOpenCreateCommunity, params.isCreateModalOpen, params.openCreateCommunity]);

  const resumePendingAuthIntent = useCallback(async (): Promise<boolean> => {
    const activeSession = sessionRef.current;
    if (!activeSession || resumeInFlightRef.current) return false;
    const resumeState = readAuthResumeState();
    if (!resumeState) return false;
    resumeInFlightRef.current = true;
    try {
      const handled = await routePendingAuthIntent(resumeState.intent, {
        create_community: () => {
          const owner = resolveAuthSubject(activeSession);
          const pending = owner && claimCommunityCreation(resumeState, owner);
          if (!pending) return false;
          setLaunch(pending);
          return true;
        },
        try_polynet_free: async () => {
          const outcome = await params.routeTryPolynetFree(activeSession);
          return outcome === "entered" || outcome === "onboarding";
        },
      });
      if (handled && resumeState.intent.reason !== "create_community") consumeAuthResumeStateIfCurrent(resumeState);
      return handled;
    } catch {
      return false;
    } finally {
      resumeInFlightRef.current = false;
    }
  }, [
    params.routeTryPolynetFree,
  ]);

  return { resumePendingAuthIntent };
}
