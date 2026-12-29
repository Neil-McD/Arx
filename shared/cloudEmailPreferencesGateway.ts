import { bootstrapConvexAuthenticatedClient } from "./convexAuthenticatedClient";

export type EmailPreferenceKey = "weeklyDigestEnabled" | "mentionEmailsEnabled" | "founderAdminEmailsEnabled";
export type CloudEmailPreferences = Record<EmailPreferenceKey, boolean>;

function normalizeEmailPreferences(value: unknown): CloudEmailPreferences {
  const row = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  return {
    weeklyDigestEnabled: row.weekly_digest_enabled !== false,
    mentionEmailsEnabled: row.mention_emails_enabled !== false,
    founderAdminEmailsEnabled: row.founder_admin_emails_enabled !== false,
  };
}

export async function loadCloudEmailPreferences<SessionT>(params: {
  session: SessionT;
}): Promise<CloudEmailPreferences> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  const payload = await client.query("emailPreferences:getMyEmailPreferences" as any, {
    authSubject,
  });
  return normalizeEmailPreferences(payload);
}

export async function updateCloudEmailPreference<SessionT>(params: {
  session: SessionT;
  key: EmailPreferenceKey;
  enabled: boolean;
}): Promise<CloudEmailPreferences> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  const payload = await client.mutation("emailPreferences:updateMyEmailPreferences" as any, {
    authSubject,
    [params.key]: params.enabled,
  });
  return normalizeEmailPreferences(payload);
}
