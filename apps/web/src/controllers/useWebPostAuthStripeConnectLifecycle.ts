import { useEffect, useRef } from "react";
import type { StripeConnectReturn } from "../../../../shared/accountCommerce";
import { resolveAuthPresentationIdentity, type AuthSessionLike } from "../../../../shared/authSession";
import { refreshCloudConnectAccount } from "../../../../shared/cloudAccountCommerceGateway";

type SessionLike = {
  user: {
    id: string;
  };
};

export function useWebPostAuthStripeConnectLifecycle<TSession extends SessionLike>(params: {
  session: TSession | null;
  stripeConnectReturn: StripeConnectReturn | null;
  clearStripeConnectReturn: () => void;
  setAccountCommerceError: (value: string | null) => void;
  loadAccountCommerceStatus: (session: TSession) => Promise<unknown>;
  startStripeConnectOnboarding: (opts?: {
    context?: "account" | "community";
    communitySlug?: string | null;
  }) => Promise<void>;
}) {
  const sessionRef = useRef(params.session);
  sessionRef.current = params.session;
  const sessionIdentity = resolveAuthPresentationIdentity(params.session as AuthSessionLike);

  useEffect(() => {
    const session = sessionRef.current;
    const connectReturn = params.stripeConnectReturn;
    if (!sessionIdentity || !session || !connectReturn) return;

    let cancelled = false;
    const run = async () => {
      try {
        if (connectReturn.action === "refresh") {
          await params.startStripeConnectOnboarding({
            context: connectReturn.context,
            communitySlug: connectReturn.communitySlug,
          });
          return;
        }
        params.setAccountCommerceError(null);
        // Stripe's notice can lag: ask Stripe directly before showing the status.
        await refreshCloudConnectAccount({ session }).catch(() => undefined);
        if (cancelled) return;
        const latestSession = sessionRef.current;
        if (
          !latestSession ||
          resolveAuthPresentationIdentity(latestSession as AuthSessionLike) !== sessionIdentity
        ) {
          return;
        }
        await params.loadAccountCommerceStatus(latestSession);
      } finally {
        if (!cancelled) {
          params.clearStripeConnectReturn();
        }
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [sessionIdentity, params.stripeConnectReturn]);
}
