import { useEffect, useState } from "react";
import { fetchCommunityLanding, joinCommunityFromLanding, type CommunityLandingPage } from "../../../../shared/cloudCommunityLandingGateway";
import { buildCommunityTabPath, buildOnboardingUrlForCommunityReturn, buildSettingsPath, buildSetupReturnUrl } from "../../../../shared/webAppRouteState";

type Props = {
  communitySlug: string;
  search: URLSearchParams;
  session: unknown | null;
  sessionCheckPending?: boolean;
};

type Viewer = Pick<CommunityLandingPage, "signed_in" | "return_app" | "viewer" | "is_owner">;

// The inbound app id is public routing context. It can never authorize membership.
export function memberDestination(page: Viewer | null, app: string) {
  if (!page?.return_app || page.return_app.app_id !== app) return "missing";
  if (!page.signed_in) return "login";
  if (page.viewer?.state === "blocked") return "blocked";
  if (page.viewer?.setup_required) return "setup";
  if (page.is_owner || page.viewer?.state === "member") return "enter";
  if (page.viewer?.state === "visitor" && page.viewer.can_rejoin_on_app) return "rejoin";
  return "unmatched";
}

// The buyer can arrive before the seller's verified event. Neither the
// account switch nor the retry may start a second checkout.
export function PurchaseRecovery({ checking, retry }: { checking?: boolean; retry: () => void }) {
  return (
    <>
      <button type="button" className="cl-secondary" disabled={checking} onClick={retry}>
        {checking ? "Checking…" : "Check access again"}
      </button>
      <a className="cl-link" href={buildSettingsPath("account")}>Check email or sign out</a>
    </>
  );
}

export function ConnectedMemberEntry({ communitySlug, search, session, sessionCheckPending }: Props) {
  const community = communitySlug.toLowerCase();
  const app = search.getAll("app").length === 1 ? search.get("app") ?? "" : "";
  const path = buildSetupReturnUrl({ kind: "community", community, app, memberOnly: true });
  const login = "/login?returnTo=" + encodeURIComponent(path + "&resume=1");
  const returned = search.has("resume") || search.has("error");
  const [state, setState] = useState<"loading" | "offline" | ReturnType<typeof memberDestination>>("loading");
  const [name, setName] = useState("");
  const [joining, setJoining] = useState(false);
  async function rejoin() {
    if (!session || joining) return;
    setJoining(true);
    try {
      const result = await joinCommunityFromLanding(session, community);
      // Stay on the member-only route. A purchase may have ended since the
      // last read, so never follow a paid-plan result into checkout.
      if (result.outcome === "joined") window.location.reload();
      else setState("unmatched");
    } catch {
      setState("offline");
    } finally {
      setJoining(false);
    }
  }

  useEffect(() => {
    if (!path) { setState("missing"); return; }
    if (sessionCheckPending) return;
    let canceled = false;
    setState("loading");
    void fetchCommunityLanding(session, community, { appId: app }).then(page => {
      if (canceled) return;
      const next = memberDestination(page, app);
      if (next === "login" && !returned && !session) return window.location.replace(login);
      if (next === "setup") return window.location.replace(buildOnboardingUrlForCommunityReturn({ community, app, memberOnly: true }));
      if (next === "enter") return window.location.replace(buildCommunityTabPath(community, "agent") ?? "/discover");
      setName(page?.return_app?.name ?? "");
      setState(next);
    }).catch(() => { if (!canceled) setState("offline"); });
    return () => { canceled = true; };
  }, [app, community, path, login, session, returned, sessionCheckPending]);

  if (state === "loading" || sessionCheckPending) return <main className="cl-page cl-loading" aria-busy="true" />;
  return (
    <main className="cl-page">
      <div className="cl-empty">
        {state === "missing" ? <h1>This member link is unavailable</h1>
          : state === "blocked" ? <h1>Community access is unavailable</h1>
          : state === "rejoin" ? <>
            <h1>Welcome back</h1>
            <p>Your purchase still gives you access. You can return without paying again.</p>
            <button type="button" className="cl-primary" disabled={joining} onClick={() => void rejoin()}>
              {joining ? "Returning…" : "Return to community"}
            </button>
          </> : state === "offline" ? <>
            <h1>Couldn’t check access</h1>
            <button className="cl-secondary" onClick={() => window.location.reload()}>Try again</button>
          </> : state === "login" ? <>
            <h1>Sign in to Polynet</h1>
            <p>Use the same email you verified with {name}.</p>
            <a className="cl-primary" href={login}>Sign in</a>
          </> : <>
            <h1>Check your account</h1>
            <p>This Polynet account doesn’t have access. Use the email you verified with {name}. If you already paid, you don’t need to buy again.</p>
            <PurchaseRecovery retry={() => window.location.reload()} />
          </>}
      </div>
    </main>
  );
}
