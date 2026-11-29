import { useState } from "react";

import {
  handbookCanApprove,
  handbookDraftNeedsConfirm,
  handbookEditorStatus,
  handbookOpenQuestions,
} from "../../../../shared/communityHandbookEditorState";
import type { EnsureSessionFn } from "../../../../shared/ensureUsableSession";
import { useWebCommunityHandbookController } from "../controllers/useWebCommunityHandbookController";
import { SettingsButton, SettingsGroup, SettingsRow, settingsFirstLinePreview } from "./SettingsRows";

export type WebCommunityHandbookEditorProps<SessionT = unknown> = {
  communityId: string | null;
  session: SessionT | null;
  ensureSession: EnsureSessionFn<SessionT>;
  bare?: boolean;
};

function shortDate(ms: number | null): string {
  if (!ms || !Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// The founder-approved handbook: facts members ask about. The agent drafts it
// from the community's own posts, lessons and events; the founder edits and
// approves; members and the agent only ever see the approved version.
export function WebCommunityHandbookEditor<SessionT>(props: WebCommunityHandbookEditorProps<SessionT>) {
  const handbook = useWebCommunityHandbookController({ ...props, enabled: Boolean(props.communityId) });
  const [open, setOpen] = useState(false);
  const [confirmingDraft, setConfirmingDraft] = useState(false);
  const drafting = handbook.view?.draft_status === "drafting" || handbook.busy === "drafting";
  const openQuestions = handbookOpenQuestions(handbook.text);
  const startDraft = () => {
    setConfirmingDraft(false);
    void handbook.requestDraft();
  };

  const preview = settingsFirstLinePreview(handbook.text);
  const isApprovedCurrent = Boolean(
    handbook.view?.approved_md && handbook.text.trim() === handbook.view.approved_md.trim(),
  );
  const meta =
    handbook.busy === "loading" && !handbook.view
      ? null
      : drafting
        ? "Drafting…"
        : handbook.view?.draft_status === "failed"
          ? "Draft failed"
          : handbook.dirty
            ? "Unsaved"
            : isApprovedCurrent
              ? `Approved ${shortDate(handbook.view?.approved_at ?? null)}`.trim()
              : handbook.view?.approved_md
                ? "Draft pending"
                : handbook.text.trim()
                  ? "Draft"
                  : "Not set";

  const status = (
    <>
      {handbookEditorStatus(handbook.view, handbook.text, handbook.dirty)}
      {openQuestions > 0 && !drafting
        ? ` ${openQuestions} ${openQuestions === 1 ? "point says" : "points say"} "Ask the founder."`
        : ""}
    </>
  );

  const rows = (
    <>
      <SettingsRow
        label="Handbook"
        help={
          <span className="guide-sm-peek">
            {handbook.busy === "loading" && !handbook.view
              ? "Loading…"
              : preview || "Who runs what, when you meet, where to start, and your norms."}
          </span>
        }
      >
        {meta ? (
          <span className={`guide-sm-meta${drafting ? " is-ai" : ""}`}>{meta}</span>
        ) : null}
        <SettingsButton
          aria-expanded={open}
          onClick={() => setOpen((cur) => !cur)}
        >
          {open ? "Close" : "Edit"}
        </SettingsButton>
      </SettingsRow>
      {open ? (
        <div className="settings-v1-row is-stacked guide-sm-panel">
          <p className="guide-sm-note">
            Who runs what, when you meet, where to start, what to bring, and your norms. The guide answers members from the approved version.
          </p>
          <div className="settings-v1-textbox">
            <textarea
              id="guide-handbook"
              aria-label="Handbook"
              className="settings-v1-input"
              rows={8}
              style={{ minHeight: "calc(8 * 1.45em + 18px)" }}
              placeholder="Draft with the guide, or write it yourself."
              value={handbook.text}
              disabled={handbook.busy !== null || drafting}
              onChange={(event) => handbook.setText(event.target.value)}
            />
            <div className="settings-v1-textbox-foot">
              <div className="settings-v1-textbox-note">
                {handbook.error ? (
                  <span className="settings-v1-error" role="alert">{handbook.error}</span>
                ) : (
                  <span role="status">{status}</span>
                )}
              </div>
              <div className="settings-v1-textbox-actions">
                {confirmingDraft ? (
                  <>
                    <SettingsButton variant="quiet" onClick={() => setConfirmingDraft(false)}>
                      Keep my changes
                    </SettingsButton>
                    <SettingsButton variant="danger" onClick={startDraft}>
                      Replace with a draft
                    </SettingsButton>
                  </>
                ) : (
                  <>
                    <SettingsButton
                      disabled={drafting || handbook.busy !== null}
                      onClick={() =>
                        handbookDraftNeedsConfirm(handbook.dirty, handbook.text)
                          ? setConfirmingDraft(true)
                          : startDraft()
                      }
                    >
                      {drafting ? "Drafting…" : "Draft with the guide"}
                    </SettingsButton>
                    <SettingsButton
                      disabled={!handbook.dirty || handbook.busy !== null}
                      onClick={() => void handbook.save()}
                    >
                      {handbook.busy === "saving" ? "Saving…" : "Save draft"}
                    </SettingsButton>
                    <SettingsButton
                      variant="primary"
                      disabled={!handbookCanApprove(handbook.view, handbook.text) || handbook.busy !== null}
                      onClick={() => void handbook.approve()}
                    >
                      {handbook.busy === "approving" ? "Approving…" : "Approve for members"}
                    </SettingsButton>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );

  if (props.bare !== false) return rows;
  return <SettingsGroup label="Handbook">{rows}</SettingsGroup>;
}
