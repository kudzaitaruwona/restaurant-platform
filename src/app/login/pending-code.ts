import { SIGN_IN_EXPIRY_SECONDS } from "@/lib/auth/sign-in-expiry";

/**
 * Keeps the code step across a refresh (#133): the email and when its code
 * expires, in this tab's sessionStorage and nowhere else (never localStorage or
 * a cookie). Gone when the tab closes, on expiry, on "Use a different email",
 * and after a sign-in. One key per session type, as the two share an origin.
 * Storage can be missing or refuse a write (private windows), so every call
 * catches and the form simply behaves as it did before.
 */
const key = (audience: string) => `sign-in-code:${audience}`;

/** The email a code is waiting for, or undefined if none is or it has run out. */
export function readPendingCode(audience: string) {
  try {
    const raw = window.sessionStorage.getItem(key(audience));
    if (raw === null) return undefined;
    const value: unknown = JSON.parse(raw);
    if (
      value &&
      typeof value === "object" &&
      "email" in value &&
      "expiresAt" in value &&
      typeof value.email === "string" &&
      typeof value.expiresAt === "number" &&
      value.email.length <= 254 &&
      value.expiresAt > Date.now()
    ) {
      return { email: value.email, expiresAt: value.expiresAt };
    }
    clearPendingCode(audience);
  } catch {
    // Unreadable or malformed: treat as none.
    clearPendingCode(audience);
  }
  return undefined;
}

/** Called each time a code goes out, so a new one restarts the clock. */
export function rememberPendingCode(audience: string, email: string) {
  try {
    const expiresAt = Date.now() + SIGN_IN_EXPIRY_SECONDS * 1000;
    window.sessionStorage.setItem(key(audience), JSON.stringify({ email, expiresAt }));
    return expiresAt;
  } catch {
    // Not kept; a refresh will start over.
    return undefined;
  }
}

export function clearPendingCode(audience: string) {
  try {
    window.sessionStorage.removeItem(key(audience));
  } catch {
    // Nothing to clear.
  }
}
