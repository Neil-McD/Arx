import type { useWebEmailPreferencesController } from "../controllers/useWebEmailPreferencesController";
import { SettingsGroup, SettingsNote, SettingsRow, SettingsSwitch } from "./SettingsRows";

export type WebEmailPreferencesSectionProps = ReturnType<typeof useWebEmailPreferencesController> & {
  isVisible: boolean;
};

const choices = [
  ["mentionEmailsEnabled", "Replies and mentions", "Unread replies, mentions and check-ins from your Guide."],
  ["founderAdminEmailsEnabled", "Join requests", "When people ask to join a community you own."],
  ["weeklyDigestEnabled", "Weekly digest", "A summary of what happened in your communities, once a week."],
] as const;

export function WebEmailPreferencesSection(props: WebEmailPreferencesSectionProps) {
  if (!props.isVisible) return null;
  const disabled = !props.preferences || props.isLoading || props.isSaving;
  return (
    <SettingsGroup label="Email">
      {choices.map(([key, label, help]) => (
        <SettingsRow key={key} label={label} help={help}>
          <SettingsSwitch
            label={label}
            checked={props.preferences?.[key] ?? false}
            disabled={disabled}
            onChange={(checked) => void props.updatePreference(key, checked)}
          />
        </SettingsRow>
      ))}
      {props.error && <SettingsNote tone="error">{props.error}</SettingsNote>}
    </SettingsGroup>
  );
}
