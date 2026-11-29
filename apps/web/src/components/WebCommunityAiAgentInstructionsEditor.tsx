import { useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { SettingsButton, SettingsGroup, SettingsRow, settingsFirstLinePreview } from "./SettingsRows";

export type WebCommunityAiAgentInstructionsEditorProps = {
  communityAgentConfigDirtyRef: MutableRefObject<boolean>;
  handleSaveCommunityAgentConfig: () => Promise<boolean> | boolean;
  handleResetCommunityAgentConfig: () => void;
  isSavingCommunityAgentConfig: boolean;
  communityAgentConfigSaveError: string | null;
  communityAgentConfigCommunitySystemPrompt: string;
  setCommunityAgentConfigCommunitySystemPrompt: Dispatch<SetStateAction<string>>;
  markCommunityAgentConfigDirty: () => void;
  bare?: boolean;
};

export function WebCommunityAiAgentInstructionsEditor(
  props: WebCommunityAiAgentInstructionsEditorProps,
) {
  const [open, setOpen] = useState(false);
  const prompt = props.communityAgentConfigCommunitySystemPrompt;
  const isDirty = props.communityAgentConfigDirtyRef.current;
  const preview = settingsFirstLinePreview(prompt);
  const meta = props.isSavingCommunityAgentConfig
    ? "Saving…"
    : props.communityAgentConfigSaveError
      ? "Couldn't save"
      : isDirty
        ? "Unsaved"
        : prompt.trim()
          ? "Custom"
          : "None";

  const rows = (
    <>
      <SettingsRow
        label="Instructions"
        help={
          <span className="guide-sm-peek">
            {preview || "How the guide should help here."}
          </span>
        }
      >
        <span className="guide-sm-meta">{meta}</span>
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
            Adds to Polynet&apos;s fixed rules for identity, safety and authority.
          </p>
          <div className="settings-v1-textbox">
            <textarea
              id="guide-instructions"
              aria-label="Instructions"
              className="settings-v1-input"
              rows={5}
              style={{ minHeight: "calc(5 * 1.45em + 18px)" }}
              placeholder="Optional instructions for this community."
              disabled={props.isSavingCommunityAgentConfig}
              value={prompt}
              onChange={(event) => {
                props.setCommunityAgentConfigCommunitySystemPrompt(event.target.value);
                props.markCommunityAgentConfigDirty();
              }}
            />
            {props.communityAgentConfigSaveError || isDirty || props.isSavingCommunityAgentConfig ? (
              <div className="settings-v1-textbox-foot">
                <div className="settings-v1-textbox-note">
                  {props.communityAgentConfigSaveError ? (
                    <span className="settings-v1-error" role="alert">
                      {props.communityAgentConfigSaveError}
                    </span>
                  ) : props.isSavingCommunityAgentConfig ? (
                    <span role="status">Saving…</span>
                  ) : (
                    <span role="status">Unsaved changes</span>
                  )}
                </div>
                <div className="settings-v1-textbox-actions">
                  {isDirty ? (
                    <>
                      <SettingsButton
                        variant="quiet"
                        disabled={props.isSavingCommunityAgentConfig}
                        onClick={() => props.handleResetCommunityAgentConfig()}
                      >
                        Cancel
                      </SettingsButton>
                      <SettingsButton
                        variant="primary"
                        disabled={props.isSavingCommunityAgentConfig}
                        onClick={() => void props.handleSaveCommunityAgentConfig()}
                      >
                        {props.isSavingCommunityAgentConfig ? "Saving…" : "Save"}
                      </SettingsButton>
                    </>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );

  if (props.bare !== false) return rows;
  return <SettingsGroup label="Instructions">{rows}</SettingsGroup>;
}
