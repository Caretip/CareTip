/**
 * Step-up for changing an account's sign-in methods (F-03).
 *
 * Linking or unlinking a social identity changes who can sign in, so a valid access token alone is
 * not enough: a leaked token (15 min) could otherwise attach an attacker's Google account and turn
 * into permanent access. The caller proves the account's own factors again:
 *
 * - support view (impersonation) is always refused;
 * - an account with a password must re-enter it;
 * - an account with 2FA must also give a current TOTP code (single use, lockout applies);
 * - an account with neither (social sign-in only) must have signed in within the last 10 minutes.
 */
import bcrypt from "bcrypt";
import { prisma } from "../prisma.js";
import * as mfaLoginService from "./mfaLogin.service.js";
import {
  assertMfaVerifyAllowed,
  clearMfaVerifyFailures,
  MfaVerifyLockedError,
  recordMfaVerifyFailure,
} from "./mfaAttemptLimit.service.js";

export const OAUTH_LINK_RECENT_LOGIN_MS = 10 * 60_000;

export type OAuthLinkStepUpCode =
  | "SUPPORT_VIEW_FORBIDDEN"
  | "REAUTH_PASSWORD_REQUIRED"
  | "REAUTH_PASSWORD_INVALID"
  | "REAUTH_TOTP_REQUIRED"
  | "REAUTH_TOTP_INVALID"
  | "REAUTH_TOTP_LOCKED"
  | "REAUTH_RECENT_LOGIN_REQUIRED";

const STATUS: Record<OAuthLinkStepUpCode, number> = {
  SUPPORT_VIEW_FORBIDDEN: 403,
  REAUTH_PASSWORD_REQUIRED: 401,
  REAUTH_PASSWORD_INVALID: 401,
  REAUTH_TOTP_REQUIRED: 401,
  REAUTH_TOTP_INVALID: 401,
  REAUTH_TOTP_LOCKED: 429,
  REAUTH_RECENT_LOGIN_REQUIRED: 401,
};

const MESSAGE: Record<OAuthLinkStepUpCode, string> = {
  SUPPORT_VIEW_FORBIDDEN: "Not available in support view.",
  REAUTH_PASSWORD_REQUIRED: "Enter your current password to continue.",
  REAUTH_PASSWORD_INVALID: "The password is not correct.",
  REAUTH_TOTP_REQUIRED: "Enter the code from your authenticator app to continue.",
  REAUTH_TOTP_INVALID: "The authenticator code is not valid.",
  REAUTH_TOTP_LOCKED: "Too many verification attempts. Please try again later.",
  REAUTH_RECENT_LOGIN_REQUIRED: "For your security, sign out and sign in again, then retry within 10 minutes.",
};

export class OAuthLinkStepUpError extends Error {
  readonly status: number;
  constructor(readonly code: OAuthLinkStepUpCode) {
    super(MESSAGE[code]);
    this.status = STATUS[code];
  }
}

/** What the client must collect before calling link/unlink (no secrets, only which factors). */
export type OAuthLinkStepUpRequirements = { password: boolean; totp: boolean; recentLogin: boolean };

export function stepUpRequirementsFor(user: { passwordHash: string | null; twoFactorEnabled: boolean }): OAuthLinkStepUpRequirements {
  const password = Boolean(user.passwordHash);
  const totp = user.twoFactorEnabled === true;
  return { password, totp, recentLogin: !password && !totp };
}

export async function assertOAuthLinkStepUp(input: {
  userId: string;
  sessionId?: string | null;
  impersonatedBy?: string | null;
  currentPassword?: unknown;
  code?: unknown;
  now?: Date;
}): Promise<void> {
  if (input.impersonatedBy) throw new OAuthLinkStepUpError("SUPPORT_VIEW_FORBIDDEN");

  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { id: true, passwordHash: true, twoFactorEnabled: true, twoFactorSecret: true },
  });
  if (!user) throw new OAuthLinkStepUpError("REAUTH_PASSWORD_INVALID");
  const need = stepUpRequirementsFor(user);

  if (need.password) {
    const password = typeof input.currentPassword === "string" ? input.currentPassword : "";
    if (!password) throw new OAuthLinkStepUpError("REAUTH_PASSWORD_REQUIRED");
    if (!(await bcrypt.compare(password, user.passwordHash!))) {
      throw new OAuthLinkStepUpError("REAUTH_PASSWORD_INVALID");
    }
  }

  if (need.totp) {
    const code = mfaLoginService.normalizeLoginTotp(input.code);
    if (!code || !user.twoFactorSecret) throw new OAuthLinkStepUpError("REAUTH_TOTP_REQUIRED");
    try {
      await assertMfaVerifyAllowed(user.id);
    } catch (e) {
      if (e instanceof MfaVerifyLockedError) throw new OAuthLinkStepUpError("REAUTH_TOTP_LOCKED");
      throw e;
    }
    const check = await mfaLoginService.verifyAndConsumeTotp(user.id, user.twoFactorSecret, code);
    if (check === "unavailable") throw new Error("MFA replay store unavailable");
    if (check !== "ok") {
      await recordMfaVerifyFailure(user.id);
      throw new OAuthLinkStepUpError("REAUTH_TOTP_INVALID");
    }
    await clearMfaVerifyFailures(user.id);
  }

  if (need.recentLogin) {
    const sid = input.sessionId?.trim();
    const session = sid
      ? await prisma.refreshToken.findUnique({
          where: { id: sid },
          select: { userId: true, revokedAt: true, sessionStartedAt: true, createdAt: true },
        })
      : null;
    const started = session?.sessionStartedAt ?? session?.createdAt ?? null;
    const now = (input.now ?? new Date()).getTime();
    if (
      !session ||
      session.userId !== user.id ||
      session.revokedAt != null ||
      !started ||
      now - started.getTime() > OAUTH_LINK_RECENT_LOGIN_MS
    ) {
      throw new OAuthLinkStepUpError("REAUTH_RECENT_LOGIN_REQUIRED");
    }
  }
}
