// Pod knowledge (docs/specs/pods-v0.md, slice 3b): the pod's own notes, in
// its right column, each a row with its date that opens in place. Everyone in the pod reads them; its hosts write them. A
// builder can publish one to the community's Knowledge, on purpose; nothing
// else leaves the pod.
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import {
  deleteCloudPodNote,
  fetchCloudPodNotes,
  formatPodDate,
  publishCloudPodNote,
  saveCloudPodNote,
  type CloudPodNotes,
} from "../../../../shared/cloudCommunityPodsGateway";
import { Btn, Icon, cx } from "./kit";
import { PanelAction, PanelLearned, PanelLine, PanelPart } from "./KitPanel";
import { PanelBrainMap, useBrainMap } from "./KitBrain";
import { KitKnowledgeCalls } from "./KitKnowledgeCalls";
import { resolveAuthSubject, type AuthSessionLike } from "../../../../shared/authSession";
import { useLiveAnswer } from "../../../../shared/liveQuery";

type Draft = { slug: string | null; title: string; text: string };

export function KitPodKnowledge(props: { session: unknown; communityId: string; channelId: string; asMember?: boolean }) {
  const [state, setState] = useState<CloudPodNotes | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [filter, setFilter] = useState("");
  const [confirm, setConfirm] = useState<{ slug: string; what: "delete" | "publish" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const call = { session: props.session, communityId: props.communityId, channelId: props.channelId };
  useEffect(() => {
    if (props.asMember) { setDraft(null); setConfirm(null); }
  }, [props.asMember]);

  // Answers are kept only for the pod still on screen: switching pods clears
  // the list at once, and a late answer for the previous pod is dropped.
  const scope = `${props.communityId}:${props.channelId}`;
  const current = useRef(scope);
  current.current = scope;
  const load = useCallback(async () => {
    const asked = `${props.communityId}:${props.channelId}`;
    try {
      const next = await fetchCloudPodNotes(call);
      if (current.current === asked) setState(next);
    } catch { if (current.current === asked) setState(null); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.session, props.communityId, props.channelId]);
  useEffect(() => { setState(null); setNotesOpen(false); setOpen(null); setDraft(null); setFilter(""); setConfirm(null); setError(null); void load(); }, [load]);

  const run = async (work: () => Promise<void>, failed: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try { await work(); await load(); } catch { setError(failed); } finally { setBusy(false); }
  };

  // Live (shared/liveQuery.ts): a note someone else adds or changes shows
  // without a reload.
  const subject = props.session ? resolveAuthSubject(props.session as AuthSessionLike) : null;
  useLiveAnswer<CloudPodNotes>(props.session, "communityPodNotes:listPodNotes",
    subject ? { authSubject: subject, communityId: props.communityId, channelId: props.channelId } : null,
    (next) => setState(next));

  // The pod's own map: its things only, read again when its notes change.
  const { map: brain } = useBrainMap(props.session, props.communityId, props.channelId);
  const [now] = useState(() => Date.now());

  if (!state) {
    return (
      <KitKnowledgeCalls
        session={props.session}
        communityId={props.communityId}
        podChannelId={props.channelId}
        compact
        asMember={props.asMember}
      />
    );
  }
  const canWrite = state.can_write && !props.asMember;
  const canPublish = state.can_publish && !props.asMember;
  const words = filter.trim().toLowerCase();
  const notes = words ? state.notes.filter((note) => `${note.title}\n${note.body_md}`.toLowerCase().includes(words)) : state.notes;
  if (!state.notes.length && !canWrite) {
    return (
      <KitKnowledgeCalls
        session={props.session}
        communityId={props.communityId}
        podChannelId={props.channelId}
        compact
        asMember={props.asMember}
      />
    );
  }

  const headerAction = !draft && (state.notes.length > 0 || canWrite) ? (
    <span className={cx("la-group")}>
      {state.notes.length > 0 ? (
        <PanelAction expanded={notesOpen} onClick={() => setNotesOpen((shown) => !shown)}>
          {notesOpen ? "Hide notes" : "View notes"}
        </PanelAction>
      ) : null}
      {canWrite ? (
        <PanelAction icon label="New note" onClick={() => { setDraft({ slug: null, title: "", text: "" }); setError(null); }}>
          <Icon name="plus" />
        </PanelAction>
      ) : null}
    </span>
  ) : null;

  return (
    <>
      <PanelPart label="What this pod knows" fact={state.notes.length ? String(state.notes.length) : null} action={headerAction}>
      {draft ? (
        <div className={cx("podform")} style={{ marginTop: 0 }}>
          <input value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} placeholder="Title" aria-label="Note title" maxLength={120} autoFocus />
          <textarea value={draft.text} onChange={(event) => setDraft({ ...draft, text: event.target.value })} placeholder="What the pod should remember." aria-label="Note" rows={7} maxLength={4000} />
          {error ? <p className={cx("bad")} role="alert">{error}</p> : null}
          <div className={cx("acts")}>
            <Btn go small disabled={busy || !draft.title.trim() || !draft.text.trim()} onClick={() => void run(async () => {
              await saveCloudPodNote({ ...call, title: draft.title, text: draft.text, ...(draft.slug ? { slug: draft.slug } : {}) });
              setDraft(null);
            }, "Couldn't save. Try again.")}>{busy ? "Saving…" : "Save"}</Btn>
            <Btn txt small onClick={() => { setDraft(null); setError(null); }}>Cancel</Btn>
          </div>
        </div>
      ) : (
        <>
          {brain ? (
            <PanelBrainMap
              map={brain}
              now={now}
              onOpen={state.notes.length ? () => setNotesOpen((shown) => !shown) : undefined}
              label={notesOpen ? "Hide pod notes" : "View pod notes"}
            />
          ) : null}
          {!state.notes.length ? <PanelLine dim>Nothing yet</PanelLine> : null}
          {notesOpen && state.notes.length > 5 ? (
            <div className={cx("podform")} style={{ marginTop: 0, marginBottom: 8 }}>
              <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Find in pod knowledge" aria-label="Find in pod knowledge" />
            </div>
          ) : null}
          {notesOpen ? notes.map((note) => (
            <div key={note.slug}>
              <PanelLearned title={note.title} when={formatPodDate(note.updated_at)} expanded={open === note.slug}
                onOpen={() => { setOpen(open === note.slug ? null : note.slug); setConfirm(null); setError(null); }} />
              {open === note.slug ? (
                <>
                  <div className={cx("podnote-body")}>
                    {note.body_md.split(/\n{2,}/).map((part, index) => (
                      <p key={index}>{part.split("\n").map((line, i) => <Fragment key={i}>{i ? <br /> : null}{line}</Fragment>)}</p>
                    ))}
                  </div>
                  <span className={cx("sub2")}>
                    {[note.written_by ? `Written by ${note.written_by}` : "Written by a host", formatPodDate(note.updated_at), note.published ? "Shared with the community" : null].filter(Boolean).join(" · ")}
                  </span>
                  {error ? <p className={cx("bad")} role="alert">{error}</p> : null}
                  {confirm?.slug === note.slug ? (
                    <div className={cx("podleave")}>
                      <span className={cx("sub2")}>
                        {confirm.what === "publish"
                          ? "Everyone in the community will be able to read this note in Knowledge. The pod's other notes stay private."
                          : "Delete this note for the whole pod?"}
                      </span>
                      <span className={cx("acts")}>
                        <Btn small disabled={busy} onClick={() => void run(async () => {
                          if (confirm.what === "publish") await publishCloudPodNote({ ...call, slug: note.slug });
                          else { await deleteCloudPodNote({ ...call, slug: note.slug }); setOpen(null); }
                          setConfirm(null);
                        }, confirm.what === "publish" ? "Couldn't share it. Try again." : "Couldn't delete it. Try again.")}>
                          {confirm.what === "publish" ? (note.published ? "Update the shared copy" : "Share with the community") : "Delete"}
                        </Btn>
                        <Btn small txt onClick={() => setConfirm(null)}>Cancel</Btn>
                      </span>
                    </div>
                  ) : canWrite || canPublish ? (
                    <div className={cx("acts")} style={{ marginTop: 6 }}>
                      {canWrite ? <Btn small onClick={() => setDraft({ slug: note.slug, title: note.title, text: note.body_md })}>Edit</Btn> : null}
                      {canPublish ? <Btn small onClick={() => setConfirm({ slug: note.slug, what: "publish" })}>{note.published ? "Update shared copy" : "Share with community"}</Btn> : null}
                      {canWrite ? <Btn small onClick={() => setConfirm({ slug: note.slug, what: "delete" })}>Delete</Btn> : null}
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          )) : null}
          {notesOpen && words && !notes.length ? <p className={cx("sub")}>Nothing matches.</p> : null}
        </>
      )}
    </PanelPart>
    <KitKnowledgeCalls
      session={props.session}
      communityId={props.communityId}
      podChannelId={props.channelId}
      compact
      asMember={props.asMember}
    />
    </>
  );
}
