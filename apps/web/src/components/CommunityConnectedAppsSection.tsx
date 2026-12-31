// Your app (one door, slice 2a): connect the builder's own app to this
// community. The app asks Polynet what someone has here, server to server
// with its secret, and hears when that changes. Secrets are shown once.
import { useCallback, useEffect, useRef, useState } from "react";
import { readAppInstall } from "../../../../shared/appInstallPrompt";
import { buildSetupReturnUrl } from "../../../../shared/webAppRouteState";
import { useAppInstallPrompt } from "./useAppInstallPrompt";
import { tryCopyTextToClipboard } from "../../../../shared/chatUi";
import { announceCommunityAppLinksChanged, COMMUNITY_PLANS_CHANGED_EVENT } from "../controllers/communityAppLinks";
import { buildCommunityPlanCheckoutUrl } from "../../../../shared/connectedAppSetupPrompt";
import {
  enableCloudDesktopAccess,
  fetchCloudConnectedApps,
  finishCloudAppSetup,
  registerCloudConnectedApp,
  registerCloudPublicConnectedApp,
  revokeCloudConnectedApp,
  rotateCloudConnectedAppSecret,
  updateCloudConnectedApp,
  type CloudConnectedApp,
  type DesktopAccess,
  type ConnectedAppOffer,
} from "../../../../shared/cloudConnectedAppsGateway";
import { SettingsButton, SettingsGroup, SettingsNote, SettingsRow, settingsButtonClass } from "./SettingsRows";
import { CommunityMacAccess } from "./CommunityMacAccess";
import { CommunityDistributionEngineerSection } from "./CommunityDistributionEngineerSection";

type Shown = { appId: string; secret?: string; signingSecret?: string };

function apiOrigin(): string {
  // The access check lives on Polynet's backend (the Convex site URL).
  const convex = String((import.meta as any).env?.VITE_CONVEX_URL ?? "");
  return convex ? convex.replace(".convex.cloud", ".convex.site") : "";
}

export function CommunityConnectedAppsSection(props: { communityId: string; communityName?: string; communitySlug?: string; communityOneLiner?: string | null; session: unknown; ensureSession: (session: any) => Promise<any | null> }) {
  const setup = useAppInstallPrompt(props.communityId, props.communitySlug, () => props.ensureSession(props.session));
  const [managing, setManaging] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [details, setDetails] = useState<string | null>(null);
  const install = details && props.communitySlug ? readAppInstall(details, props.communitySlug) : null;
  const [apps, setApps] = useState<CloudConnectedApp[] | null>(null);
  const [desktop, setDesktop] = useState<DesktopAccess>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [adding, setAdding] = useState<{ mode: "public" | "confidential"; name: string; originUrl: string; appUrl: string; webhookUrl: string } | null>(null);
  // One address at a time: where members open the app, where webhooks go, or adding a Sign in with Polynet callback.
  const [editing, setEditing] = useState<{ appId: string; field: "appUrl" | "webhookUrl" | "addRedirect"; url: string } | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [offers, setOffers] = useState<ConnectedAppOffer[]>([]);
  const latestRead = useRef(0);
  const [copied, setCopied] = useState<string | null>(null);

  const withSession = async <T,>(work: (session: any) => Promise<T>): Promise<T | null> => {
    const session = await props.ensureSession(props.session);
    return session ? await work(session) : null;
  };
  const load = useCallback(async () => {
    const read = ++latestRead.current;
    setLoadFailed(false);
    setOffers([]);
    try {
      const current = await withSession(session => fetchCloudConnectedApps({ session, communityId: props.communityId }));
      if (!current) throw new Error("signed_out");
      if (read !== latestRead.current) return;
      setApps(current.apps);
      setDesktop(current.desktop);
      setOffers(current.offers);
    } catch {
      if (read === latestRead.current) setLoadFailed(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.communityId]);
  useEffect(() => {
    setApps(null);
    void load();
    return () => { latestRead.current++; };
  }, [load]);
  useEffect(() => {
    if (setup.state !== "ready") return;
    const reload = () => { void load(); };
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [setup.state, load]);
  // Refresh the copyable offers after a change to plans or billing.
  useEffect(() => {
    const reload = () => { void load(); };
    window.addEventListener(COMMUNITY_PLANS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(COMMUNITY_PLANS_CHANGED_EVENT, reload);
  }, [load]);

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try { await work(); await load(); announceCommunityAppLinksChanged(); }
    catch (failure) {
      const code = String((failure as Error)?.message ?? "");
      setError(code.includes("signed_out") ? "Sign in again and retry."
        : code.includes("setup_required") ? "Copy a fresh prompt from the same account that manages this community."
        : code.includes("already_connected") || code.includes("ambiguous") ? "Check the existing app first. Its connection hasn’t been changed."
        : code.includes("webhook_url_invalid") ? "Use your app's public https address for webhooks."
        : code.includes("origin_invalid") ? "Use a public https website address (or http://localhost:PORT for local dev)."
        : code.includes("redirect_paths_invalid") ? "Callback paths must start with / and have no query or # fragment."
        : code.includes("redirect_url_invalid") ? "Use a public https callback URL (or http://localhost for local dev) with no # fragment."
        : code.includes("redirect_urls_full") ? "Each app can register up to five sign-in callback URLs."
        : code.includes("connected_app_url_invalid") ? "Use your app's public https address."
        : code.includes("apps_full") ? "A community can connect up to three apps."
          : code.includes("name_required") ? "Give your app a name." : "Couldn't save. Try again.");
    } finally { setBusy(false); }
  };

  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);
  if (loadFailed && !shown) return (
    <SettingsGroup>
      <SettingsRow label="Couldn’t check connected apps" help="Check your sign-in and try again.">
        <SettingsButton onClick={() => { setApps(null); void load(); }}>Try again</SettingsButton>
      </SettingsRow>
    </SettingsGroup>
  );
  if (!apps) return <SettingsNote>Checking connected apps…</SettingsNote>;
  const origin = apiOrigin();
  const communityUrl = props.communitySlug ? `${window.location.origin}/c/${encodeURIComponent(props.communitySlug)}` : null;
  const copyText = (key: string, text: string, fallbackError = "Couldn't copy. Try again.") => {
    void tryCopyTextToClipboard(text).then((ok) => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (!ok) {
        setError(fallbackError);
        return;
      }
      setCopied(key);
      copyTimerRef.current = window.setTimeout(() => {
        setCopied((current) => (current === key ? null : current));
        copyTimerRef.current = null;
      }, 2000);
    });
  };
  const macControls = {
    busy, copied: copied === "mac",
    onEnable: () => void run(async () => {
      const session = await props.ensureSession(props.session);
      if (!session) throw new Error("signed_out");
      await enableCloudDesktopAccess({ session, communityId: props.communityId });
    }),
    onCopy: (url: string) => {
      setError(null);
      copyText("mac", url, "Couldn’t copy automatically. Select the community link and copy it manually.");
    },
  };
  const addressRow = (app: CloudConnectedApp, field: "appUrl" | "webhookUrl") => {
    const isApp = field === "appUrl";
    const value = isApp ? app.app_url : app.webhook_url;
    const open = editing?.appId === app.app_id && editing.field === field;
    return (
      <SettingsRow label={isApp ? "App address" : "Webhook"}
        help={open ? undefined : value ?? (isApp ? "Optional. Add an address to show this app in member navigation." : "Not set.")}
        stacked={open}>
        {open ? (
          <span className="settings-v1-inline-edit">
            <input className="settings-v1-input" value={editing!.url} autoFocus inputMode="url"
              aria-label={isApp ? "App address" : "Webhook address"}
              placeholder={isApp ? "https://your-app.com" : "https://your-app.com/polynet/webhook"}
              onChange={(event) => setEditing({ ...editing!, url: event.target.value })} />
            <SettingsButton variant="quiet" onClick={() => setEditing(null)}>Cancel</SettingsButton>
            <SettingsButton variant="primary" disabled={busy} onClick={() => void run(async () => {
              const saved = await withSession((session) => updateCloudConnectedApp({ session, communityId: props.communityId, appId: app.app_id, [field]: editing!.url.trim() }));
              if (saved?.webhook_signing_secret) setShown({ appId: app.app_id, signingSecret: saved.webhook_signing_secret });
              setEditing(null);
            })}>Save</SettingsButton>
          </span>
        ) : (
          <SettingsButton disabled={busy} onClick={() => setEditing({ appId: app.app_id, field, url: value ?? "" })}>{value ? "Change" : "Add"}</SettingsButton>
        )}
      </SettingsRow>
    );
  };
  return (
    <>
      {props.communitySlug && !shown && !adding && !editing ? (
        <SettingsGroup>
          <SettingsRow label="Connect your website or app" help={<span role="status">{setup.help}</span>}>
            <SettingsButton variant="primary" disabled={busy || setup.state === "copying"} onClick={() => void setup.copy()}>
              {setup.label}
            </SettingsButton>
          </SettingsRow>
          {details !== null ? (
            <SettingsRow label="Finish agent setup" htmlFor="app-setup-json" stacked
              help={install ? `Connect ${install.origin} to this community. It can grant and withdraw its own memberships.`
                : "Only use public connection details from your own project. Never paste a secret."}>
              <input id="app-setup-json" className="settings-v1-input" autoComplete="off" spellCheck={false}
                value={details} maxLength={5000} placeholder="Public setup JSON" autoFocus
                onChange={event => setDetails(/psk_|whsec_/i.test(event.target.value) ? "" : event.target.value)} />
              <SettingsButton variant="quiet" onClick={() => setDetails(null)}>Cancel</SettingsButton>
              <SettingsButton disabled={busy || !install} onClick={() => void run(async () => {
                if (!install) return;
                const result = await withSession(session => finishCloudAppSetup({ session, communityId: props.communityId, input: install }));
                if (!result || !["connected", "existing"].includes(result.status)) throw new Error("setup_required");
                setDetails(null);
              })}>Connect</SettingsButton>
            </SettingsRow>
          ) : null}
        </SettingsGroup>
      ) : null}
      {shown ? (
        <SettingsGroup label="Copy these now. They won't be shown again.">
          {shown.secret ? <SettingsRow label="App secret" help="Keep it on your server." stacked><code className="settings-v1-code">{shown.secret}</code></SettingsRow> : null}
          {shown.signingSecret ? <SettingsRow label="Webhook signing secret" stacked><code className="settings-v1-code">{shown.signingSecret}</code></SettingsRow> : null}
          <SettingsRow label="">
            <SettingsButton variant="primary" onClick={() => setShown(null)}>I've saved them</SettingsButton>
          </SettingsRow>
        </SettingsGroup>
      ) : null}
      {desktop && desktop.status !== "enabled" && !shown && !adding && !editing ? (
        <SettingsGroup><CommunityMacAccess desktop={desktop} {...macControls} /></SettingsGroup>
      ) : null}
      {apps.map((app) => {
        const isPublic = app.client_kind === "public";
        const memberPath = app.app_url && props.communitySlug && buildSetupReturnUrl({
          kind: "community", community: props.communitySlug, app: app.app_id, memberOnly: true,
        });
        const mac = desktop?.status === "enabled" && desktop.appId === app.app_id ? desktop : null;
        const manage = (
          <SettingsButton disabled={busy} aria-expanded={managing === app.app_id} onClick={() => {
            setManaging(managing === app.app_id ? null : app.app_id);
            setEditing(null);
            setConfirmRevoke(null);
            setError(null);
          }}>{managing === app.app_id ? "Done" : "Manage"}</SettingsButton>
        );
        return (
        <SettingsGroup key={app.app_id}>
          {mac ? <CommunityMacAccess desktop={mac} {...macControls} manage={manage} appName={app.name} /> : (
            <SettingsRow label={app.name} help={app.app_url ?? (isPublic ? "Browser app" : "Server app")}>
              {manage}
            </SettingsRow>
          )}
          {managing === app.app_id ? <>
          <SettingsRow
            label={isPublic ? "Client ID" : "App ID"}
            help={isPublic ? "Public browser app — zero secrets required." : app.secret_hint ? `Server app · Secret ends ${app.secret_hint}` : "Server app · Key managed by your backend"}
          >
            <span className="settings-v1-value is-mono">{app.app_id}</span>
          </SettingsRow>
          {isPublic && app.allowed_origins?.length ? (
            <SettingsRow label="Allowed origin" help="Direct browser requests from this exact origin are authorized with PKCE.">
              <span className="settings-v1-value is-mono">{app.allowed_origins.join(", ")}</span>
            </SettingsRow>
          ) : null}
          {addressRow(app, "appUrl")}
          {memberPath ? (
            <SettingsRow label="Member link" help="Opens chat for members. Never sends a buyer to checkout.">
              <a href={memberPath} target="_blank" rel="noreferrer" className={settingsButtonClass()}>Open member link</a>
            </SettingsRow>
          ) : null}
          {isPublic ? null : addressRow(app, "webhookUrl")}
          <SettingsRow
            label="Sign-in callbacks"
            help={
              editing?.appId === app.app_id && editing.field === "addRedirect"
                ? undefined
                : (app.redirect_urls?.length ?? 0) > 0
                  ? `${app.redirect_urls.length} registered for Sign in with Polynet.`
                  : "Needed only if your app uses Sign in with Polynet."
            }
            stacked={(app.redirect_urls?.length ?? 0) > 0 || (editing?.appId === app.app_id && editing.field === "addRedirect")}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%" }}>
              {(app.redirect_urls ?? []).map((url) => (
                <div key={url} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span className="settings-v1-value is-mono" style={{ overflowWrap: "anywhere" }}>{url}</span>
                  <SettingsButton
                    variant="quiet"
                    disabled={busy}
                    onClick={() => void run(async () => {
                      await withSession((session) => updateCloudConnectedApp({
                        session,
                        communityId: props.communityId,
                        appId: app.app_id,
                        redirectUrls: (app.redirect_urls ?? []).filter((item) => item !== url),
                      }));
                    })}
                  >
                    Remove
                  </SettingsButton>
                </div>
              ))}
              {editing?.appId === app.app_id && editing.field === "addRedirect" ? (
                <span className="settings-v1-inline-edit">
                  <input
                    className="settings-v1-input"
                    value={editing.url}
                    autoFocus
                    inputMode="url"
                    aria-label="Sign-in callback address"
                    placeholder={isPublic ? `${app.allowed_origins?.[0] ?? "https://your-app.com"}/` : "https://your-app.com/api/auth/polynet/callback"}
                    onChange={(event) => setEditing({ ...editing, url: event.target.value })}
                  />
                  <SettingsButton variant="quiet" onClick={() => setEditing(null)}>Cancel</SettingsButton>
                  <SettingsButton
                    variant="primary"
                    disabled={busy || !editing.url.trim()}
                    onClick={() => void run(async () => {
                      await withSession((session) => updateCloudConnectedApp({
                        session,
                        communityId: props.communityId,
                        appId: app.app_id,
                        redirectUrls: [...(app.redirect_urls ?? []), editing.url.trim()],
                      }));
                      setEditing(null);
                    })}
                  >
                    Save
                  </SettingsButton>
                </span>
              ) : (app.redirect_urls?.length ?? 0) < 5 ? (
                <div>
                  <SettingsButton
                    disabled={busy}
                    onClick={() => { setError(null); setEditing({ appId: app.app_id, field: "addRedirect", url: "" }); }}
                  >
                    Add callback URL
                  </SettingsButton>
                </div>
              ) : null}
            </div>
          </SettingsRow>
          {isPublic ? null : (
            <SettingsRow label="Secret" help="Makes a new one. The old one stops working.">
              <SettingsButton disabled={busy} onClick={() => void run(async () => {
                const result = await withSession((session) => rotateCloudConnectedAppSecret({ session, communityId: props.communityId, appId: app.app_id }));
                if (result) setShown({ appId: app.app_id, secret: result.secret });
              })}>New secret</SettingsButton>
            </SettingsRow>
          )}
          <SettingsRow label="Disconnect" help={mac
            ? "Stops sign-ins and updates for this app. Copies already saved on members’ Macs stay there."
            : "Members lose the link, and your app loses access."}>
            {confirmRevoke === app.app_id ? (
              <>
                <SettingsButton variant="quiet" onClick={() => setConfirmRevoke(null)}>Keep</SettingsButton>
                <SettingsButton variant="danger" disabled={busy} onClick={() => void run(async () => {
                  await withSession((session) => revokeCloudConnectedApp({ session, communityId: props.communityId, appId: app.app_id }));
                  setConfirmRevoke(null);
                })}>Confirm disconnect</SettingsButton>
              </>
            ) : (
              <SettingsButton variant="danger" disabled={busy} onClick={() => setConfirmRevoke(app.app_id)}>Disconnect</SettingsButton>
            )}
          </SettingsRow>
          </> : null}
        </SettingsGroup>
        );
      })}
      {!adding && error ? <SettingsNote tone="error">{error}</SettingsNote> : null}
      {!shown && !adding ? (
        <SettingsGroup>
          <SettingsRow label="Other setup options" help="Connect manually or finish agent setup.">
            <SettingsButton variant="quiet" aria-expanded={advanced} onClick={() => setAdvanced(value => !value)}>
              {advanced ? "Hide options" : "Show options"}
            </SettingsButton>
          </SettingsRow>
        </SettingsGroup>
      ) : null}
      {advanced && !shown ? <>
      {adding ? (
        <SettingsGroup label={adding.mode === "public" ? "Connect a web app or 3D world (zero secrets)" : "Connect a server app (advanced)"}>
          <SettingsRow label="Connection type" help={adding.mode === "public" ? "Recommended for frontend apps, SPAs, and interactive worlds. Uses browser PKCE with no API keys or backend proxy." : "For apps that verify outside-Stripe sales, receive webhooks, or check access server-to-server."}>
            <span style={{ display: "inline-flex", gap: 8, flexWrap: "wrap" }}>
              <SettingsButton
                variant={adding.mode === "public" ? "primary" : "quiet"}
                onClick={() => { setError(null); setAdding({ ...adding, mode: "public" }); }}
              >
                Web app (zero secrets)
              </SettingsButton>
              <SettingsButton
                variant={adding.mode === "confidential" ? "primary" : "quiet"}
                onClick={() => { setError(null); setAdding({ ...adding, mode: "confidential" }); }}
              >
                Server app (secret)
              </SettingsButton>
            </span>
          </SettingsRow>
          <SettingsRow label="Name" htmlFor="app-name">
            <input id="app-name" className="settings-v1-input" value={adding.name} maxLength={60} placeholder={adding.mode === "public" ? "e.g. Eon City" : "e.g. Distribution Engineer"} autoFocus
              onChange={(event) => setAdding({ ...adding, name: event.target.value })} />
          </SettingsRow>
          {adding.mode === "public" ? (
            <SettingsRow label="Website URL" htmlFor="app-origin" help="Use the final website address after redirects. Add a member link later under Manage → App address.">
              <input id="app-origin" className="settings-v1-input" value={adding.originUrl} placeholder="https://your-world.com" inputMode="url"
                onChange={(event) => setAdding({ ...adding, originUrl: event.target.value })} />
            </SettingsRow>
          ) : (
            <>
              <SettingsRow label="App address" htmlFor="app-url" help="Members get a link to it in your left column.">
                <input id="app-url" className="settings-v1-input" value={adding.appUrl} placeholder="https://your-app.com" inputMode="url"
                  onChange={(event) => setAdding({ ...adding, appUrl: event.target.value })} />
              </SettingsRow>
              <SettingsRow label="Webhook" htmlFor="app-webhook" help="Optional. Where Polynet tells your app about changes.">
                <input id="app-webhook" className="settings-v1-input" value={adding.webhookUrl} placeholder="https://your-app.com/polynet/webhook" inputMode="url"
                  onChange={(event) => setAdding({ ...adding, webhookUrl: event.target.value })} />
              </SettingsRow>
            </>
          )}
          <SettingsRow label="" help={error ? <span className="settings-v1-error" role="alert">{error}</span> : undefined}>
            <SettingsButton variant="quiet" onClick={() => { setAdding(null); setError(null); }}>Cancel</SettingsButton>
            <SettingsButton
              variant="primary"
              disabled={busy || !adding.name.trim() || (adding.mode === "public" && !adding.originUrl.trim())}
              onClick={() => void run(async () => {
                if (adding.mode === "public") {
                  let parsed: URL;
                  try {
                    parsed = new URL(adding.originUrl.trim());
                  } catch {
                    throw new Error("connected_app_origin_invalid");
                  }
                  const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "/";
                  await withSession((session) => registerCloudPublicConnectedApp({
                    session,
                    communityId: props.communityId,
                    name: adding.name.trim(),
                    origin: parsed.origin,
                    redirectPaths: path === "/" ? ["/"] : ["/", path],
                  }));
                  setAdding(null);
                  return;
                }
                const result = await withSession((session) => registerCloudConnectedApp({ session, communityId: props.communityId, name: adding.name, appUrl: adding.appUrl.trim() || undefined, webhookUrl: adding.webhookUrl.trim() || undefined }));
                if (result) { setShown({ appId: result.app_id, secret: result.secret, signingSecret: result.webhook_signing_secret }); setAdding(null); }
              })}
            >
              {busy ? "Connecting…" : "Connect app"}
            </SettingsButton>
          </SettingsRow>
        </SettingsGroup>
      ) : apps.length < 3 ? (
        <SettingsGroup>
          <SettingsRow label="Manual setup" help="For a website, an interactive world or a server app.">
            <SettingsButton variant="secondary" onClick={() => { setError(null); setAdding({ mode: "public", name: "", originUrl: "", appUrl: "", webhookUrl: "" }); }}>Connect an app</SettingsButton>
          </SettingsRow>
          {props.communitySlug && details === null && !shown && !editing ? (
            <SettingsRow label="Finish in this browser" help="For agents without the PolyNet tool.">
              <SettingsButton variant="quiet" onClick={() => { setError(null); setDetails(""); }}>Finish agent setup</SettingsButton>
            </SettingsRow>
          ) : null}
        </SettingsGroup>
      ) : null}
      {apps.length && origin ? (
        <SettingsGroup label="Integration details">
          <SettingsRow label="API address"><span className="settings-v1-value is-mono">{origin}</span></SettingsRow>
          {communityUrl ? <SettingsRow label="Link to your community" help="Share this page for membership options and member sign-in."><span className="settings-v1-value is-mono">{communityUrl}</span></SettingsRow> : null}
          {communityUrl && offers.length > 0 ? (() => {
            const linkedApps = apps.filter((item) => Boolean(item.app_url));
            const linkTargets: Array<CloudConnectedApp | null> = linkedApps.length > 0 ? linkedApps : [null];
            return linkTargets.map((targetApp) => (
              <SettingsRow
                key={targetApp ? `plan-links:${targetApp.app_id}` : "plan-links:community"}
                label={
                  targetApp && linkTargets.length > 1
                    ? `Direct plan checkout links (${targetApp.name})`
                    : "Direct plan checkout links"
                }
                help={
                  targetApp
                    ? `Select a plan and return buyers to ${targetApp.name} after checkout.`
                    : "Select a plan on your community checkout page."
                }
                stacked
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%" }}>
                  {offers.map((offer) => {
                    const link = buildCommunityPlanCheckoutUrl({ checkoutUrl: offer.checkout_url, appId: targetApp?.app_id });
                    const copyKey = [targetApp?.app_id, offer.key, offer.billing_period].join(":");
                    return (
                      <div key={copyKey} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <span className="settings-v1-value is-mono" style={{ overflowWrap: "anywhere" }}>
                          {offer.title} · {offer.price}/{offer.billing_period === "annual" ? "year" : "month"} · {link}
                        </span>
                        <SettingsButton onClick={() => copyText(copyKey, link)}>
                          {copied === copyKey ? "Copied" : "Copy link"}
                        </SettingsButton>
                      </div>
                    );
                  })}
                </div>
              </SettingsRow>
            ));
          })() : null}
          <SettingsRow label="The guide" help="How connected apps work, step by step.">
            <a className={settingsButtonClass()} href="/docs/guides/connect-your-app" target="_blank" rel="noreferrer">Read the guide</a>
          </SettingsRow>
        </SettingsGroup>
      ) : null}
      </> : null}
      <CommunityDistributionEngineerSection
        communityId={props.communityId}
        session={props.session}
        ensureSession={props.ensureSession}
      />
    </>
  );
}
