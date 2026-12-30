export const PROFILE_DISPLAY_NAME_MAX_CHARS = 120;
export const PROFILE_BIO_MAX_CHARS = 500;

export type ProfileTextValidationResult =
  | { ok: true; value: string | null }
  | { ok: false; reason: "too_long" };

function validateProfileText(
  value: unknown,
  maxChars: number,
): ProfileTextValidationResult {
  const normalized = String(value ?? "").trim();
  if (normalized.length > maxChars) {
    return { ok: false, reason: "too_long" };
  }
  return { ok: true, value: normalized || null };
}

export function validateProfileDisplayName(value: unknown): ProfileTextValidationResult {
  return validateProfileText(value, PROFILE_DISPLAY_NAME_MAX_CHARS);
}

// A provider can supply the email address as its name claim. Never use
// that as an automatic public name, even briefly while profiles load.
export function signInDisplayName(value: unknown): string | null {
  const result = validateProfileDisplayName(value);
  return result.ok && result.value && !result.value.includes("@") ? result.value : null;
}

export function validateProfileBio(value: unknown): ProfileTextValidationResult {
  return validateProfileText(value, PROFILE_BIO_MAX_CHARS);
}
