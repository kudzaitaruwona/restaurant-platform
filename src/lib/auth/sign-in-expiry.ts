/**
 * How long a sign-in link or code lasts. Better Auth's `expiresIn` for both
 * (src/lib/auth/index.ts) and the form's own timer for keeping the code step
 * across a refresh (#133). Kept free of imports so the browser can load it.
 */
export const SIGN_IN_EXPIRY_MINUTES = 10;
export const SIGN_IN_EXPIRY_SECONDS = SIGN_IN_EXPIRY_MINUTES * 60;
