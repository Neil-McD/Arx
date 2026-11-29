import { useCallback, useEffect, useRef, useState } from "react";

import { resolveAuthPresentationIdentity } from "../../../../shared/authSession";
import {
  loadCloudEmailPreferences,
  updateCloudWeeklyDigestPreference,
} from "../../../../shared/cloudEmailPreferencesGateway";
import type { AuthSession } from "../auth";

export function useWebEmailPreferencesController(params: {
  session: AuthSession | null;
  ensureSession?: (session?: AuthSession | null) => Promise<AuthSession | null>;
  isEnabled: boolean;
}) {
  const [weeklyDigestEnabled, setWeeklyDigestEnabled] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sessionRef = useRef(params.session);
  sessionRef.current = params.session;
  const ensureSessionRef = useRef(params.ensureSession);
  ensureSessionRef.current = params.ensureSession;
  const scopeGenRef = useRef(0);
  const sessionIdentity = resolveAuthPresentationIdentity(params.session);

  useEffect(() => {
    const gen = ++scopeGenRef.current;
    let cancelled = false;
    const activeSession = sessionRef.current;
    if (!sessionIdentity || !activeSession || !params.isEnabled) {
      setWeeklyDigestEnabled(false);
      setHasLoaded(false);
      setIsLoading(false);
      setIsSaving(false);
      setError(null);
      return () => {
        cancelled = true;
        scopeGenRef.current += 1;
      };
    }

    setHasLoaded(false);
    setIsLoading(true);
    setIsSaving(false);
    setError(null);
    void (async () => {
      try {
        const usableSession = ensureSessionRef.current
          ? await ensureSessionRef.current(activeSession)
          : activeSession;
        if (cancelled || scopeGenRef.current !== gen) return;
        if (!usableSession) {
          setError("Polynet could not load your email preference.");
          return;
        }
        const preferences = await loadCloudEmailPreferences({ session: usableSession });
        if (!cancelled && scopeGenRef.current === gen) {
          setWeeklyDigestEnabled(preferences.weekly_digest_enabled);
          setHasLoaded(true);
        }
      } catch {
        if (!cancelled && scopeGenRef.current === gen) {
          setError("Polynet could not load your email preference.");
        }
      } finally {
        if (!cancelled && scopeGenRef.current === gen) setIsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      scopeGenRef.current += 1;
    };
  }, [params.isEnabled, sessionIdentity]);

  const updateWeeklyDigestEnabled = useCallback(
    async (enabled: boolean): Promise<void> => {
      const activeSession = sessionRef.current;
      if (!activeSession || !hasLoaded || isLoading || isSaving) return;
      const gen = scopeGenRef.current;
      const previous = weeklyDigestEnabled;
      setWeeklyDigestEnabled(enabled);
      setIsSaving(true);
      setError(null);
      try {
        const usableSession = ensureSessionRef.current
          ? await ensureSessionRef.current(activeSession)
          : activeSession;
        if (scopeGenRef.current !== gen) return;
        if (!usableSession) {
          setWeeklyDigestEnabled(previous);
          setError("Polynet could not save your email preference. Try again.");
          return;
        }
        const preferences = await updateCloudWeeklyDigestPreference({
          session: usableSession,
          enabled,
        });
        if (scopeGenRef.current !== gen) return;
        setWeeklyDigestEnabled(preferences.weekly_digest_enabled);
      } catch {
        if (scopeGenRef.current !== gen) return;
        setWeeklyDigestEnabled(previous);
        setError("Polynet could not save your email preference. Try again.");
      } finally {
        if (scopeGenRef.current === gen) setIsSaving(false);
      }
    }, [hasLoaded, isLoading, isSaving, weeklyDigestEnabled],
  );

  return {
    weeklyDigestEnabled,
    hasLoaded,
    isLoading,
    isSaving,
    error,
    updateWeeklyDigestEnabled,
  };
}
