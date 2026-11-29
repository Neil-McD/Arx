import { useCallback, useRef } from "react";

import {
  consumeAuthResumeStateIfCurrent,
  readAuthResumeState,
} from "../../../../shared/authResumeState";
import { routePendingAuthIntent } from "../../../../shared/authResumeRouter";
import type {
  CreateCommunityIntentDraft,
} from "../../../../shared/createCommunityIntent";
import type { AuthSession } from "../auth";

export function useWebPendingAuthIntentController(params: {
  session: AuthSession | null;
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

  const resumePendingAuthIntent = useCallback(async (): Promise<boolean> => {
    const activeSession = sessionRef.current;
    if (!activeSession || resumeInFlightRef.current) return false;
    const resumeState = readAuthResumeState();
    if (!resumeState) return false;
    resumeInFlightRef.current = true;
    try {
      const handled = await routePendingAuthIntent(resumeState.intent, {
        create_community: (payload) => {
          params.openCreateCommunity(payload.draft);
          return true;
        },
        try_polynet_free: async () => {
          const outcome = await params.routeTryPolynetFree(activeSession);
          return outcome === "entered" || outcome === "onboarding";
        },
      });
      if (handled) consumeAuthResumeStateIfCurrent(resumeState);
      return handled;
    } catch {
      return false;
    } finally {
      resumeInFlightRef.current = false;
    }
  }, [
    params.openCreateCommunity,
    params.routeTryPolynetFree,
  ]);

  return { resumePendingAuthIntent };
}
