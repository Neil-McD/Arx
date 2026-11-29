import { useCallback, useEffect, useRef, useState } from "react";

import { resolveAuthPresentationIdentity } from "../../../../shared/authSession";
import {
  loadCloudEmailPreferences,
  updateCloudWeeklyDigestPreference,
} from "../../../../shared/cloudEmailPreferencesGateway";
import type { AuthSession } from "../auth";

export function useWebEmailPreferencesController(params: {
  session: AuthSession | null;
  isEnabled: boolean;
}) {
  const [weeklyDigestEnabled, setWeeklyDigestEnabled] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sessionRef = useRef(params.session);
  sessionRef.current = params.session;
  const sessionIdentity = resolveAuthPresentationIdentity(params.session);

  useEffect(() => {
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
      };
    }

    setHasLoaded(false);
    setIsLoading(true);
    setError(null);
    void loadCloudEmailPreferences({ session: activeSession })
      .then((preferences) => {
        if (!cancelled) {
          setWeeklyDigestEnabled(preferences.weekly_digest_enabled);
          setHasLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) setError("Polynet could not load your email preference.");
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [params.isEnabled, sessionIdentity]);

  const updateWeeklyDigestEnabled = useCallback(
    async (enabled: boolean): Promise<void> => {
      const activeSession = sessionRef.current;
      if (!activeSession || !hasLoaded || isLoading || isSaving) return;
      const previous = weeklyDigestEnabled;
      setWeeklyDigestEnabled(enabled);
      setIsSaving(true);
      setError(null);
      try {
        const preferences = await updateCloudWeeklyDigestPreference({
          session: activeSession,
          enabled,
        });
        setWeeklyDigestEnabled(preferences.weekly_digest_enabled);
      } catch {
        setWeeklyDigestEnabled(previous);
        setError("Polynet could not save your email preference. Try again.");
      } finally {
        setIsSaving(false);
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
