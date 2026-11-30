import "server-only";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { emailOTP, magicLink } from "better-auth/plugins";
import { after } from "next/server";
import {
  adminAuthAccount,
  adminAuthRateLimit,
  adminAuthSession,
  adminAuthUser,
  adminAuthVerification,
  staffAuthAccount,
  staffAuthRateLimit,
  staffAuthSession,
  staffAuthUser,
  staffAuthVerification,
} from "@/db/schema";
import { getEnv } from "@/lib/env";
import { authDatabase } from "./database";
import {
  clearCodeAttempts,
  SIGN_IN_CODES_PAUSED,
  spendCodeAttempt,
} from "./code-limit";
import {
  SESSION_MAX_AGE_SECONDS,
  secureCookies,
  sessionCookieName,
} from "./cookies";
import {
  APP_NAME,
  emailSender,
  signInCodeEmail,
  signInLinkEmail,
  type Email,
} from "./email";
import { findPlatformAdminId, findStaffIdentity, recordFirstSignIn } from "./identity";
import { isSignInPage, returnPath, signInPages } from "./return-to";
import { SIGN_IN_EXPIRY_MINUTES, SIGN_IN_EXPIRY_SECONDS } from "./sign-in-expiry";

/**
 * Sign-in (S-27, S-30). Two separate Better Auth instances, one per session type
 * (D-07): own cookie, own tables, own URLs and own database login (S-28). The
 * only way in is an email that already belongs to an active staff record or a
 * platform admin.
 */
export type Audience = "staff" | "admin";

const schemas = {
  staff: {
    user: staffAuthUser,
    session: staffAuthSession,
    account: staffAuthAccount,
    verification: staffAuthVerification,
    rateLimit: staffAuthRateLimit,
  },
  admin: {
    user: adminAuthUser,
    session: adminAuthSession,
    account: adminAuthAccount,
    verification: adminAuthVerification,
    rateLimit: adminAuthRateLimit,
  },
};

const signInExpirySeconds = SIGN_IN_EXPIRY_SECONDS;

const SEND_CODE_PATH = "/email-otp/send-verification-otp";
const USE_CODE_PATH = "/sign-in/email-otp";
const SIGN_OUT_PATH = "/sign-out";
/** The sends that must say where to go back to, in the body. */
const RETURNING_SENDS = new Set(["/sign-in/magic-link", "/sign-in/social"]);
const OPEN_LINK_PATH = "/magic-link/verify";

const invalidCallbackUrl = () =>
  new APIError("FORBIDDEN", { code: "INVALID_CALLBACK_URL", message: "Invalid callbackURL" });

/**
 * Better Auth takes any address on this origin. Sign-in only goes back to the
 * audience's own pages, whoever made the request (S-30 in detail).
 */
function refuseOtherReturns(audience: Audience, values: Record<string, unknown> | undefined) {
  const { callbackURL, newUserCallbackURL, errorCallbackURL } = values ?? {};
  const bad =
    [callbackURL, newUserCallbackURL].some(
      (value) => value !== undefined && returnPath(value, audience) === undefined,
    ) ||
    (errorCallbackURL !== undefined && !isSignInPage(errorCallbackURL, audience));
  if (bad) throw invalidCallbackUrl();
}

/**
 * The hook runs before Better Auth checks the address, so it sees whatever was
 * posted. Only something that could be an address gets a row: 254 characters is
 * the most an address can have, which also keeps the key far under Postgres's
 * index limit. Anything else goes on to Better Auth's own answer.
 */
function couldBeAnEmail(email: unknown): email is string {
  return typeof email === "string" && email.length <= 254 && email.includes("@");
}

/**
 * Postgres can't store a NUL byte in text. Better Auth's code lookup would hit
 * that and answer 500, so a NUL is refused here, as the 400 an invalid address
 * gets.
 */
const hasNul = (email: unknown) => typeof email === "string" && email.includes("\0");

export const basePath = (audience: Audience) => `/api/auth/${audience}`;

const mayUseSignIn = async (audience: Audience, email: string) =>
  (audience === "staff"
    ? await findStaffIdentity(email)
    : await findPlatformAdminId(email)) !== undefined;

function createAuth(audience: Audience) {
  const env = getEnv();
  if (!env.AUTH_SECRET) {
    throw new Error("AUTH_SECRET is missing, so nobody can sign in.");
  }
  const sender = emailSender();

  /**
   * Sends only to someone who may sign in, and answers everyone the same way,
   * so the sign-in form can't be used to find out who works where. Runs after
   * the response for the same reason: a provider call would be a timing tell.
   */
  async function deliver(email: string, compose: () => Email) {
    if (await mayUseSignIn(audience, email)) await sender.send(compose());
  }

  /** The one gate every way in passes through. Refusals name no reason. */
  async function refuseUnlessAllowed(email: string, verified: boolean) {
    if (verified && (await mayUseSignIn(audience, email))) return;
    throw new APIError("FORBIDDEN", {
      code: "sign_in_refused",
      message: "This email can't sign in here.",
    });
  }

  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = env;

  return betterAuth({
    appName: APP_NAME,
    baseURL: env.NEXT_PUBLIC_APP_URL,
    basePath: basePath(audience),
    secret: env.AUTH_SECRET,
    database: drizzleAdapter(authDatabase(audience), {
      provider: "pg",
      schema: schemas[audience],
    }),
    telemetry: { enabled: false },
    session: {
      // Idle expiry: each use pushes it out, at most once a day. See src/proxy.ts
      // for the cookie's half of this.
      expiresIn: SESSION_MAX_AGE_SECONDS,
      updateAge: 24 * 60 * 60,
    },
    // In the database because memory would be per-instance on Vercel. Tests and
    // development sign in far faster than anyone should.
    rateLimit: {
      enabled: process.env.NODE_ENV === "production",
      storage: "database",
    },
    // The ceiling on codes, per email (S-30). Everyone is counted the same,
    // known or not, so being refused says nothing about who works where. A
    // malformed body goes on to fail Better Auth's own validation.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === SIGN_OUT_PATH && audience === "admin") {
          // Here rather than at the top of the file: the seam imports this one.
          const { leaveOnSignOut } = await import("@/lib/tenant/platform-admin");
          await leaveOnSignOut(new Headers(ctx.headers));
          return;
        }
        if (RETURNING_SENDS.has(ctx.path) || ctx.path === OPEN_LINK_PATH) {
          // Without one Better Auth makes one up: "/", which an emailed link would
          // then be refused for, or this origin.
          if (RETURNING_SENDS.has(ctx.path) && ctx.body?.callbackURL === undefined) {
            throw invalidCallbackUrl();
          }
          refuseOtherReturns(audience, ctx.body);
          refuseOtherReturns(audience, ctx.query);
          return;
        }
        if (ctx.path !== SEND_CODE_PATH && ctx.path !== USE_CODE_PATH) return;
        const email: unknown = ctx.body?.email;
        if (hasNul(email)) {
          throw new APIError("BAD_REQUEST", {
            code: "INVALID_EMAIL",
            message: "Invalid email",
          });
        }
        if (!couldBeAnEmail(email)) return;
        if (await spendCodeAttempt(audience, email.toLowerCase())) return;
        throw new APIError("TOO_MANY_REQUESTS", {
          code: SIGN_IN_CODES_PAUSED,
          message: "Too many sign-in codes for this email.",
        });
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== USE_CODE_PATH || !ctx.context.newSession) return;
        const { email } = ctx.context.newSession.user;
        await clearCodeAttempts(audience, email.toLowerCase());
      }),
    },
    account: {
      // Google only tells us who someone is. We never call it for them, so its
      // tokens would be credentials kept for nothing.
      updateAccountOnSignIn: false,
    },
    advanced: {
      cookiePrefix: audience,
      useSecureCookies: secureCookies(),
      // Off by default under test, and we want the tests to see it.
      disableOriginCheck: false,
      backgroundTasks: { handler: (task) => after(task) },
      // It would insist on the password and OAuth token columns we left out on
      // purpose (S-27). The integration tests sign in for real instead.
      database: { validateSchema: false },
    },
    onAPIError: {
      errorURL: new URL(signInPages[audience], env.NEXT_PUBLIC_APP_URL).toString(),
    },
    socialProviders:
      GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: GOOGLE_CLIENT_ID,
              clientSecret: GOOGLE_CLIENT_SECRET,
              prompt: "select_account",
              disableIdTokenSignIn: true,
            },
          }
        : undefined,
    plugins: [
      magicLink({
        expiresIn: signInExpirySeconds,
        storeToken: "hashed",
        sendMagicLink: async ({ email, url }, context) => {
          const delivery = deliver(email, () =>
            signInLinkEmail(email, url, SIGN_IN_EXPIRY_MINUTES),
          );
          await context?.context.runInBackgroundOrAwait(delivery);
        },
      }),
      emailOTP({
        expiresIn: signInExpirySeconds,
        storeOTP: "hashed",
        allowedAttempts: 3,
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (type !== "sign-in") return;
          await deliver(email, () =>
            signInCodeEmail(email, otp, SIGN_IN_EXPIRY_MINUTES),
          );
        },
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            await refuseUnlessAllowed(user.email, user.emailVerified);
          },
        },
      },
      session: {
        create: {
          before: async (session, context) => {
            const user = await context?.context.internalAdapter.findUserById(
              session.userId,
            );
            await refuseUnlessAllowed(user?.email ?? "", !!user?.emailVerified);
          },
          // Joined (S-42): every way in makes a session, so this catches them all.
          after: async (session, context) => {
            if (audience !== "staff") return;
            const user = await context?.context.internalAdapter.findUserById(
              session.userId,
            );
            // "Joined" is only shown, so a failure here must never fail a sign-in.
            // Better Auth rethrows an after-hook's error. No address in the log.
            if (user) {
              await recordFirstSignIn(user.email).catch((error: unknown) => {
                console.error("Couldn't record a first sign-in (S-42):", error instanceof Error ? error.message : error);
              });
            }
          },
        },
      },
      account: {
        create: {
          before: async (account) => ({
            data: {
              ...account,
              accessToken: undefined,
              refreshToken: undefined,
              idToken: undefined,
              accessTokenExpiresAt: undefined,
              refreshTokenExpiresAt: undefined,
            },
          }),
        },
      },
    },
  });
}

const instances: Partial<Record<Audience, ReturnType<typeof createAuth>>> = {};

/** Built on first use: `next build` has no secrets, and importing needs none. */
function getAuth(audience: Audience) {
  return (instances[audience] ??= createAuth(audience));
}

/**
 * Everything sign-in uses, and nothing else. Better Auth ships far more (email
 * and password, password reset, account linking), and a list of what's allowed
 * can't go stale the way a list of what's forbidden does.
 */
const signInPaths = new Set([
  "/sign-in/magic-link",
  "/magic-link/verify",
  "/email-otp/send-verification-otp",
  "/sign-in/email-otp",
  "/sign-in/social",
  "/callback/google",
  SIGN_OUT_PATH,
]);

export function handleAuthRequest(audience: Audience, request: Request) {
  const path = new URL(request.url).pathname.slice(basePath(audience).length);
  if (!signInPaths.has(path)) return new Response(null, { status: 404 });
  return getAuth(audience).handler(request);
}

/** This request's session and whose email it is, if it has one. */
export async function sessionOf(audience: Audience, requestHeaders: Headers) {
  // Most anonymous requests stop here, with no database call.
  const cookie = requestHeaders.get("cookie") ?? "";
  if (!cookie.includes(sessionCookieName(audience))) return undefined;

  const session = await getAuth(audience).api.getSession({
    headers: requestHeaders,
  });
  return session ? { id: session.session.id, email: session.user.email } : undefined;
}
