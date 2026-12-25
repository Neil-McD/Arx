// How someone chose to sign in, when they've already said. Without one, the
// hosted sign-in page asks.
export type SignInMethod = "google" | "email";

export function readSignInMethod(value: unknown): SignInMethod | undefined {
  return value === "google" || value === "email" ? value : undefined;
}
