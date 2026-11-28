// Better Auth adapter (ADR-0003). It proves who is holding a phone; it grants nothing in a ward.
// Domain authority comes only from person_auth_link + membership (packages/db authorizeActor),
// so a fresh sign-in with no linked person is authenticated but forbidden everywhere.
import { createHash } from "node:crypto";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { phoneNumber } from "better-auth/plugins/phone-number";
import type { Pool } from "pg";

export interface OtpSender {
  // Local stacks hand the code to the mock-delivery sink; a live adapter needs separate authorization.
  sendOtp(phoneNumber: string, code: string): Promise<void>;
}

export interface AuthOptions {
  pool: Pool;
  secret: string;
  publicOrigin: string;
  otp: OtpSender;
  // Secure cookies everywhere except the labelled local-http exception (design decision T2-008 item 1):
  // main.ts passes false only when PUBLIC_BASE_URL is plain http outside production.
  secureCookies: boolean;
}

// Design decision T2-008 item 1: the session travels only as this cookie. Pinned here rather than left to
// library defaults, so an upgrade cannot loosen it.
export const SESSION_COOKIE_ATTRIBUTES = { httpOnly: true, sameSite: "lax", path: "/" } as const;

// E.164 only: the plugin otherwise accepts any string.
const E164 = /^\+[1-9][0-9]{7,14}$/;

// Internal activation-only factory seam. Never mount this instance on raw HTTP routes.
export interface EntryActivationFactoryOptions {
  database: NonNullable<BetterAuthOptions["database"]>;
  verifyOTP: NonNullable<NonNullable<Parameters<typeof phoneNumber>[0]>["verifyOTP"]>;
  allowAccountCreation: boolean;
}
export interface InternalSessionFactoryOptions {
  kind: "session-read";
  database: NonNullable<BetterAuthOptions["database"]>;
}
export function createAuth(options: AuthOptions, internal?: EntryActivationFactoryOptions | InternalSessionFactoryOptions) {
  const activation = internal && !("kind" in internal) ? internal : undefined;
  const sessionRead = internal && "kind" in internal && internal.kind === "session-read";
  return betterAuth({
    database: internal?.database ?? options.pool,
    secret: options.secret,
    baseURL: options.publicOrigin,
    basePath: "/v1/auth",
    trustedOrigins: [options.publicOrigin],
    telemetry: { enabled: false },
    logger: internal ? { disabled: true } : undefined, // never log private activation SDK/SQL errors
    emailAndPassword: { enabled: false },
    advanced: {
      cookiePrefix: "seats",
      useSecureCookies: options.secureCookies,
      defaultCookieAttributes: { ...SESSION_COOKIE_ATTRIBUTES, secure: options.secureCookies },
      database: { generateId: "uuid" },
    },
    user: {
      modelName: "identity_user",
      fields: {
        emailVerified: "email_verified",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    session: {
      // Every request reads the session row, so sign-out or deletion revokes at once (contract 04).
      cookieCache: { enabled: false },
      // Internal GET reads defer both refresh and expired deletion; response cookies are discarded.
      deferSessionRefresh: sessionRead ? true : undefined,
      modelName: "identity_session",
      fields: {
        expiresAt: "expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
        ipAddress: "ip_address",
        userAgent: "user_agent",
        userId: "user_id",
      },
    },
    account: {
      modelName: "identity_account",
      fields: {
        accountId: "account_id",
        providerId: "provider_id",
        userId: "user_id",
        accessToken: "access_token",
        refreshToken: "refresh_token",
        idToken: "id_token",
        accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    verification: {
      modelName: "identity_verification",
      fields: {
        expiresAt: "expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    plugins: [
      phoneNumber({
        otpLength: 6,
        verifyOTP: activation?.verifyOTP,
        expiresIn: 300,
        allowedAttempts: 3,
        phoneNumberValidator: (value) => E164.test(value),
        sendOTP: async ({ phoneNumber: to, code }) => {
          await options.otp.sendOtp(to, code);
        },
        // Every verified number gets the same neutral result: an identity with no ward authority.
        // The synthetic address is never contacted and reveals nothing about the number.
        signUpOnVerification: activation && !activation.allowAccountCreation ? undefined : {
          getTempEmail: (value) => `${createHash("sha256").update(value).digest("hex").slice(0, 32)}@phone.seats.invalid`,
          getTempName: () => "Unlinked phone sign-in",
        },
        schema: {
          user: {
            fields: {
              phoneNumber: "phone_number",
              phoneNumberVerified: "phone_number_verified",
            },
          },
        },
      }),
    ],
  });
}

export type SeatsAuth = ReturnType<typeof createAuth>;
