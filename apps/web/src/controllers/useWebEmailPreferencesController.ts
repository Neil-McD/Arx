import { useCallback, useEffect, useRef, useState } from "react";

import { resolveAuthPresentationIdentity } from "../../../../shared/authSession";
import {
  loadCloudEmailPreferences,
  updateCloudEmailPreference,
  type CloudEmailPreferences,
  type EmailPreferenceKey,
} from "../../../../shared/cloudEmailPreferencesGateway";
import type { AuthSession } from "../auth";

export function useWebEmailPreferencesController(params: {
  session: AuthSession | null;
  ensureSession?: (session?: AuthSession | null) => Promise<AuthSession | null>;
  isEnabled: boolean;
}) {
  const [preferences, setPreferences] = useState<CloudEmailPreferences | null>(null);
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
      setPreferences(null);
      setIsLoading(false);
      setIsSaving(false);
      setError(null);
      return () => {
        cancelled = true;
        scopeGenRef.current += 1;
      };
    }

    setPreferences(null);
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
          setPreferences(preferences);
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

  const updatePreference = useCallback(
    async (key: EmailPreferenceKey, enabled: boolean): Promise<void> => {
      const activeSession = sessionRef.current;
      if (!activeSession || !preferences || isLoading || isSaving) return;
      const gen = scopeGenRef.current;
      setPreferences({ ...preferences, [key]: enabled });
      setIsSaving(true);
      setError(null);
      try {
        const usableSession = ensureSessionRef.current
          ? await ensureSessionRef.current(activeSession)
          : activeSession;
        if (scopeGenRef.current !== gen) return;
        if (!usableSession) {
          setPreferences(preferences);
          setError("Polynet could not save your email preference. Try again.");
          return;
        }
        const saved = await updateCloudEmailPreference({
          key,
          session: usableSession,
          enabled,
        });
        if (scopeGenRef.current !== gen) return;
        setPreferences(saved);
      } catch {
        if (scopeGenRef.current !== gen) return;
        setPreferences(preferences);
        setError("Polynet could not save your email preference. Try again.");
      } finally {
        if (scopeGenRef.current === gen) setIsSaving(false);
      }
    }, [preferences, isLoading, isSaving],
  );

  return {
    preferences,
    isLoading,
    isSaving,
    error,
    updatePreference,
  };
}
