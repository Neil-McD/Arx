export {
  beginOAuthSignIn,
  bootstrapSessionDetailed,
  ensureAuthSessionForAuthenticatedSendResult,
  ensureAuthSessionForRequestResult,
  fetchWithAuthShared,
  fetchWithPublicShared,
  getAuthPublicKey,
  getAuthUrl,
  isAuthJwtExpired,
  isLikelyAuthJwt,
  logoutAuthSessionRemote,
  readAuthError,
  refreshAuthSessionResult,
  refreshAuthSessionWithLockResult,
} from "../../../shared/authCore";
export type {
  AuthBridgeBootstrapTrace,
  AuthSession,
  AuthSessionBootstrapResult,
  AuthSessionEnsureResult,
  AuthSessionRefreshResult,
  AuthSessionRefreshResultInFlightRef,
  AuthUser,
} from "../../../shared/authCore";
export {
  beginBrowserSignedOutState,
  clearAuthFlowPending,
  clearAuthSignedOutIntentMarker,
  hasRecentAuthFlowPending,
  markAuthFlowPending,
  AUTH_SIGNED_OUT_INTENT_KEY,
} from "./authBrowserMarkers";
