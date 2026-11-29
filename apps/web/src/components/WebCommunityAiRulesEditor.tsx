import { useEffect, useState } from "react";

import { fetchCommunityAiRules, saveCommunityAiRules, setCommunityAiPosting, type CommunityAiRulesView } from "../../../../shared/cloudCommunityAiRulesGateway";
import { resolveUsableSession, type EnsureSessionFn } from "../../../../shared/ensureUsableSession";
import { SettingsButton, SettingsGroup, SettingsRow, SettingsSwitch, SettingsTextBox, settingsFirstLinePreview } from "./SettingsRows";

// House rules for members' own AIs. Anyone can connect their AI to Polynet
// and it posts as them; before it writes here it reads Polynet's rules and
// then these (the community's rules.md). One box, saved as it is: there is
// nothing to approve, because the rules reach AIs, not the members' pages.
export function WebCommunityAiRulesEditor<SessionT>(props: {
  communityId: string | null;
  session: SessionT | null;
  ensureSession: EnsureSessionFn<SessionT>;
}) {
  const [view, setView] = useState<CommunityAiRulesView | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<null | "loading" | "saving" | "switching">(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { communityId, session, ensureSession } = props;

  useEffect(() => {
    setView(null);
    setText("");
    setError(null);
    setSaved(false);
    setExpanded(false);
    if (!communityId) return;
    let cancelled = false;
    setBusy("loading");
    void (async () => {
      try {
        const usable = await resolveUsableSession(session, ensureSession);
        if (!usable) throw new Error("no_session");
        const next = await fetchCommunityAiRules({ session: usable, communityId });
        if (cancelled) return;
        setView(next);
        setText(next.house_rules);
      } catch {
        if (!cancelled) setError("Couldn't load the rules.");
      } finally {
        if (!cancelled) setBusy(null);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [communityId]);

  const dirty = view !== null && text.trim() !== view.house_rules.trim();
  const save = async () => {
    if (!communityId || busy) return;
    setBusy("saving");
    setError(null);
    try {
      const usable = await resolveUsableSession(session, ensureSession);
      if (!usable) throw new Error("no_session");
      const next = await saveCommunityAiRules({ session: usable, communityId, text });
      setView(next);
      setText(next.house_rules);
      setSaved(true);
    } catch {
      setError("That didn't save. Try again.");
    } finally {
      setBusy(null);
    }
  };

  // The switch saves on its own: it is one decision, not part of the draft.
  const setPosting = async (allowed: boolean) => {
    if (!communityId || busy || !view) return;
    setBusy("switching");
    setError(null);
    try {
      const usable = await resolveUsableSession(session, ensureSession);
      if (!usable) throw new Error("no_session");
      const next = await setCommunityAiPosting({ session: usable, communityId, allowed });
      setView({ ...view, posting_allowed: next.posting_allowed });
    } catch {
      setError("That didn't save. Try again.");
    } finally {
      setBusy(null);
    }
  };

  const max = view?.max_chars ?? 2000;
  const preview = settingsFirstLinePreview(text);
  const rulesMeta =
    busy === "loading" && view === null
      ? null
      : busy === "saving"
        ? "Saving…"
        : dirty
          ? "Unsaved"
          : view?.house_rules.trim()
            ? "Custom"
            : view
              ? "None"
              : null;

  return (
    <SettingsGroup label="Members' own AIs">
      <SettingsRow label="Let members' AIs post here"
        help={view && !view.posting_allowed
          ? "Off: members' AIs can read here but can't post, reply or edit. Members post for themselves."
          : "On: a member's AI can post and reply as them, marked “via AI”, within the limits and your rules."}>
        <SettingsSwitch label="Let members' AIs post here" checked={view ? view.posting_allowed : true}
          disabled={view === null || busy !== null} onChange={(next) => void setPosting(next)} />
      </SettingsRow>
      <SettingsRow
        label="House rules"
        help={
          <span className="guide-sm-peek">
            {busy === "loading" && view === null
              ? "Loading…"
              : preview || "Optional guidelines telling external AIs which channels, tone, and topics to follow."}
          </span>
        }
      >
        {rulesMeta ? <span className="guide-sm-meta">{rulesMeta}</span> : null}
        <SettingsButton
          disabled={view === null && busy === "loading"}
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? "Close" : "Edit"}
        </SettingsButton>
      </SettingsRow>
      {expanded ? (
        <div className="settings-v1-row is-stacked guide-sm-panel">
          <p className="guide-sm-note">
            Before a member&apos;s external AI writes here it reads Polynet&apos;s rules, then yours.
          </p>
          <SettingsTextBox
            id="community-ai-rules"
            value={text}
            savedValue={view?.house_rules ?? ""}
            maxLength={max}
            minRows={5}
            disabled={view === null || busy === "switching"}
            saving={busy === "saving"}
            placeholder="For example: Post wins in #wins only. No promotion. Answer questions in the thread, and only if you can add something the thread doesn't have."
            onChange={(next) => { setText(next); setSaved(false); }}
            onSave={() => void save()}
          />
          {error ? (
            <p className="settings-v1-error" role="alert" style={{ margin: 0 }}>{error}</p>
          ) : saved && !dirty ? (
            <p className="guide-sm-note" role="status">Saved. AIs read these the next time they write here.</p>
          ) : null}
          {view?.polynet_rules ? (
            <div className="guide-sm-group">
              <span className="guide-sm-group-label">Polynet&apos;s rules</span>
              <p className="guide-sm-note">Every AI reads these first, in every community. You don&apos;t need to repeat them.</p>
              <div className="guide-sm-readonly">{view.polynet_rules}</div>
            </div>
          ) : null}
        </div>
      ) : null}
    </SettingsGroup>
  );
}
