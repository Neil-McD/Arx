import {
  useEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";

type SessionLike = {
  user: {
    id: string;
  };
};

// The signed-in account's billing status: loaded on sign-in, cleared on sign-out.
// Keyed on user ID (not the mutable session object) so routine token rotations
// never trigger redundant billing queries.
export function useWebPostAuthBillingLifecycle<
  TSession extends SessionLike,
  TBillingStatus,
>(params: {
  session: TSession | null;
  setAccountCommerceStatus: Dispatch<SetStateAction<TBillingStatus | null>>;
  setAccountCommerceError: Dispatch<SetStateAction<string | null>>;
  setIsLoadingAccountCommerce: Dispatch<SetStateAction<boolean>>;
  loadAccountCommerceStatus: (session: TSession) => Promise<TBillingStatus | null>;
}) {
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const sessionUserId = String(params.session?.user?.id ?? "").trim() || null;

  useEffect(() => {
    const latest = paramsRef.current;
    const session = latest.session;
    if (!sessionUserId || !session) {
      latest.setAccountCommerceStatus(null);
      latest.setAccountCommerceError(null);
      latest.setIsLoadingAccountCommerce(false);
      return;
    }
    void latest.loadAccountCommerceStatus(session);
  }, [sessionUserId]);
}
