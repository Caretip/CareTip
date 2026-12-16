import { prisma } from "../prisma.js";
import { writeAuditLog, writeAuditLogStrict } from "./audit.service.js";
import { sendSignInMethodSecurityEmail } from "./accountEmailChange.service.js";
import { EmailNotVerifiedLoginError } from "../utils/httpErrors.js";
import {
  authResultForUserRecord,
  normalizeLoginEmail,
  type AuthIntendedRole,
  type AuthResult,
} from "./auth.service.js";
import { needsMfaLoginChallenge } from "./mfaLogin.service.js";
import { scheduleWelcomeEmailBestEffort } from "./emailVerification.service.js";
import { applyEmailVerificationBypassIfEligible } from "./emailVerificationBypass.service.js";
import { isSubscriptionBasicDefaultEnabled } from "../config/featureFlags.js";
import { provisionInternalBasicSubscription } from "./subscription.service.js";
import { generateUniqueBusinessSlugForName } from "./business.service.js";
import { registerEmployeeWithInvite } from "./employeeInvite.service.js";
import { resolveUserPreferredLocale } from "../emails/i18nEmail.js";
import {
  isOAuthProviderId,
  verifyOAuthIdentity,
  OAuthTokenVerificationError,
  OAUTH_TOKEN_VERIFICATION_FAILED_CODE,
  type OAuthProviderId,
  type VerifiedIdentity,
} from "./oauth/verifyIdentity.js";
import { logFacebookOAuthDiagnostic } from "./oauth/facebookOAuthDiagnostic.js";
import {
  AUTH_OAUTH_DEMO_ACCOUNT_LINK_FORBIDDEN_CODE,
  AUTH_OAUTH_DEMO_ACCOUNT_LINK_FORBIDDEN_MESSAGE,
  AUTH_OAUTH_GENERIC_FAILURE_MESSAGE,
  AUTH_OAUTH_LINK_FAILED_MESSAGE,
  AUTH_OAUTH_SIGN_IN_FAILED_CODE,
} from "./authDisclosureMessages.js";
import { isWalkthroughDemoAccount } from "../lib/walkthroughDemoAccounts.js";
import {
  MERCHANT_LEGAL_ACCEPTANCE_CONTEXT,
  recordMerchantLegalAcceptance,
  requireMerchantLegalSnapshot,
} from "../lib/merchantLegalAcceptance.js";

/** Uniform public OAuth failure (no account-existence / linking / admin oracle). */
export const OAUTH_SIGN_IN_FAILED_CODE = AUTH_OAUTH_SIGN_IN_FAILED_CODE;
export const OAUTH_SIGN_IN_FAILED_MESSAGE = AUTH_OAUTH_GENERIC_FAILURE_MESSAGE;

/**
 * @deprecated Legacy codes/messages — public OAuth now returns {@link OAUTH_SIGN_IN_FAILED_*}.
 * Kept so older clients mapping these strings still receive a safe generic via ERROR_MAP fallbacks.
 */
export const GOOGLE_ACCOUNT_NOT_REGISTERED_MESSAGE = OAUTH_SIGN_IN_FAILED_MESSAGE;
export const GOOGLE_ACCOUNT_NOT_REGISTERED_CODE = "GOOGLE_ACCOUNT_NOT_REGISTERED" as const;
export const GOOGLE_TOKEN_VERIFICATION_FAILED_CODE = OAUTH_TOKEN_VERIFICATION_FAILED_CODE;

export const OAUTH_ACCOUNT_NOT_REGISTERED_CODE = "OAUTH_ACCOUNT_NOT_REGISTERED" as const;
export const OAUTH_ACCOUNT_NOT_REGISTERED_MESSAGE = OAUTH_SIGN_IN_FAILED_MESSAGE;

/** @deprecated Use OAUTH_SIGN_IN_FAILED_CODE */
export const OAUTH_LINKING_REQUIRED_CODE = "OAUTH_LINKING_REQUIRED" as const;
/** @deprecated Use OAUTH_SIGN_IN_FAILED_MESSAGE */
export const OAUTH_LINKING_REQUIRED_MESSAGE = OAUTH_SIGN_IN_FAILED_MESSAGE;

export const OAUTH_EMAIL_REQUIRED_CODE = "OAUTH_EMAIL_REQUIRED" as const;
export const OAUTH_EMAIL_REQUIRED_MESSAGE =
  "Facebook did not provide an email address. Enable email permission in Facebook Login, or use another sign-in method.";

/** @deprecated */
export const OAUTH_EMAIL_ALREADY_REGISTERED_MESSAGE = OAUTH_SIGN_IN_FAILED_MESSAGE;

export { OAuthTokenVerificationError, OAUTH_TOKEN_VERIFICATION_FAILED_CODE };
/** @deprecated alias */
export const GoogleTokenVerificationError = OAuthTokenVerificationError;

type OAuthBody = {
  idToken: string;
  intendedRole?: AuthIntendedRole;
  isLogin: boolean;
  name?: string;
  businessName?: string;
  inviteCode?: string;
  businessType?: string;
  location?: string;
  locale?: string;
  /** The user's own explicit acceptance; required to create a business account. */
  merchantLegalAccepted?: boolean;
};

/** OAuth identity succeeded but TOTP is still required — no access JWT is minted. */
export type OAuthMfaPendingResult = { mfaPending: true; userId: string };

export type OAuthAuthOutcome = AuthResult | OAuthMfaPendingResult;

export function isOAuthMfaPending(result: OAuthAuthOutcome): result is OAuthMfaPendingResult {
  return (
    typeof result === "object" &&
    result != null &&
    "mfaPending" in result &&
    result.mfaPending === true &&
    typeof result.userId === "string"
  );
}

function completeOAuthSession(
  user: Parameters<typeof needsMfaLoginChallenge>[0] & { id: string },
  sessionUser: Parameters<typeof authResultForUserRecord>[0],
  log: Record<string, unknown>,
): OAuthAuthOutcome {
  if (needsMfaLoginChallenge(user)) {
    return { mfaPending: true, userId: user.id };
  }
  const session = authResultForUserRecord(sessionUser);
  console.info("[oauth] SESSION_CREATED", JSON.stringify({ userId: session.user.id, ...log }));
  return session;
}

const businessIncludeForOAuth = {
  select: {
    id: true,
    name: true,
    verificationStatus: true,
    onboardingVerificationStatus: true,
    kycVerificationStatus: true,
    businessType: true,
    registeredAddress: true,
  },
} as const;

const userIncludeForOAuth = {
  business: businessIncludeForOAuth,
  employee: { select: { id: true, name: true, avatar: true, businessId: true } },
  oauthAccounts: { select: { provider: true, subject: true } },
} as const;

/** Public OAuth failure that must not distinguish account existence, linking, or admin routing. */
export class OAuthSignInFailedError extends Error {
  readonly code = OAUTH_SIGN_IN_FAILED_CODE;

  constructor(message = OAUTH_SIGN_IN_FAILED_MESSAGE) {
    super(message);
    this.name = "OAuthSignInFailedError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Facebook redirect signup: email already belongs to an existing CareTip user. */
export class OAuthAccountExistsError extends OAuthSignInFailedError {
  constructor(message = OAUTH_SIGN_IN_FAILED_MESSAGE) {
    super(message);
    this.name = "OAuthAccountExistsError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * @deprecated Prefer {@link OAuthSignInFailedError}. Kept for call-site compatibility;
 * no longer exposes email/provider on the wire.
 */
export class OAuthLinkingRequiredError extends OAuthSignInFailedError {
  /** @deprecated Not returned to clients */
  readonly email: string;
  /** @deprecated Not returned to clients */
  readonly provider: OAuthProviderId;

  constructor(email: string, provider: OAuthProviderId) {
    super(OAUTH_SIGN_IN_FAILED_MESSAGE);
    this.name = "OAuthLinkingRequiredError";
    this.email = email;
    this.provider = provider;
  }
}

export class OAuthEmailRequiredError extends Error {
  readonly code = OAUTH_EMAIL_REQUIRED_CODE;

  constructor(message = OAUTH_EMAIL_REQUIRED_MESSAGE) {
    super(message);
    this.name = "OAuthEmailRequiredError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export const OAUTH_DEMO_ACCOUNT_LINK_FORBIDDEN_CODE = AUTH_OAUTH_DEMO_ACCOUNT_LINK_FORBIDDEN_CODE;
export const OAUTH_DEMO_ACCOUNT_LINK_FORBIDDEN_MESSAGE =
  AUTH_OAUTH_DEMO_ACCOUNT_LINK_FORBIDDEN_MESSAGE;

/** Authenticated Settings: walkthrough/demo accounts must not link personal IdPs. */
export class OAuthDemoAccountLinkForbiddenError extends Error {
  readonly code = OAUTH_DEMO_ACCOUNT_LINK_FORBIDDEN_CODE;

  constructor(message = OAUTH_DEMO_ACCOUNT_LINK_FORBIDDEN_MESSAGE) {
    super(message);
    this.name = "OAuthDemoAccountLinkForbiddenError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

async function loadOAuthSessionUser(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: userIncludeForOAuth,
  });
  if (!user) {
    throw new Error("Invalid email or password");
  }
  return user;
}

async function findUserByOAuthSubject(provider: OAuthProviderId, subject: string) {
  const link = await prisma.oAuthAccount.findUnique({
    where: { provider_subject: { provider, subject } },
    select: { userId: true },
  });
  if (!link) return null;
  return loadOAuthSessionUser(link.userId);
}

async function createOAuthAccountRow(input: {
  userId: string;
  identity: VerifiedIdentity;
  tx?: Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
}) {
  const db = input.tx ?? prisma;
  return db.oAuthAccount.create({
    data: {
      userId: input.userId,
      provider: input.identity.provider,
      subject: input.identity.subject,
      emailAtLink: input.identity.email,
      displayName: input.identity.displayName,
    },
  });
}

function providerLabel(provider: OAuthProviderId): string {
  return provider === "google" ? "Google" : provider === "apple" ? "Apple" : "Facebook";
}

export async function authenticateWithOAuth(
  providerRaw: string,
  body: OAuthBody,
  opts?: { acceptLanguage?: string | null; facebookDiagnosticId?: string },
): Promise<OAuthAuthOutcome> {
  if (!isOAuthProviderId(providerRaw)) {
    throw new Error("Unsupported OAuth provider. Use google, apple, or facebook.");
  }
  const provider = providerRaw;
  const facebookDiagnosticId =
    provider === "facebook" ? opts?.facebookDiagnosticId?.trim() || undefined : undefined;

  const idToken = body.idToken?.trim();
  if (!idToken) {
    throw new Error("idToken is required");
  }

  if (facebookDiagnosticId) {
    logFacebookOAuthDiagnostic(facebookDiagnosticId, "authenticate_entered", {
      provider: "facebook",
      isLogin: body.isLogin,
      hasIdToken: true,
    });
    logFacebookOAuthDiagnostic(facebookDiagnosticId, "identity_verify_start", {
      provider: "facebook",
    });
  }

  const verified = await verifyOAuthIdentity(provider, idToken, {
    facebookDiagnosticId,
  });

  if (facebookDiagnosticId) {
    logFacebookOAuthDiagnostic(facebookDiagnosticId, "identity_verified", {
      facebookUserId: verified.subject,
      hasId: Boolean(verified.subject),
      hasName: Boolean(verified.displayName),
      hasEmail: Boolean(verified.email),
    });
  }

  // Facebook signup/login account creation requires email; login by subject alone is OK if already linked.
  if (provider === "facebook" && !verified.email && body.isLogin === false) {
    if (facebookDiagnosticId) {
      logFacebookOAuthDiagnostic(facebookDiagnosticId, "email_required", {
        case: "D",
        channel: "signup_precheck",
        errorClass: "OAuthEmailRequiredError",
        errorCode: OAUTH_EMAIL_REQUIRED_CODE,
      });
    }
    throw new OAuthEmailRequiredError();
  }
  if (provider === "google" && !verified.emailVerified) {
    throw new OAuthTokenVerificationError("google", "Google email is not verified");
  }
  if (provider === "google" && !verified.email) {
    throw new OAuthTokenVerificationError("google", "Google did not provide an email address");
  }

  const preferredLocale = body.locale?.trim()
    ? resolveUserPreferredLocale(body.locale)
    : null;

  if (body.isLogin) {
    if (facebookDiagnosticId) {
      logFacebookOAuthDiagnostic(facebookDiagnosticId, "oauth_subject_lookup", {
        facebookUserId: verified.subject,
      });
    }
    let sessionUser = await findUserByOAuthSubject(provider, verified.subject);

    if (facebookDiagnosticId) {
      logFacebookOAuthDiagnostic(facebookDiagnosticId, "oauth_subject_lookup_result", {
        facebookUserId: verified.subject,
        linkedAccountFound: Boolean(sessionUser),
        isLogin: true,
      });
    }

    if (!sessionUser) {
      // No linked OAuthAccount — never auto-link by email. Same failure for
      // missing account, email-owned account, and admin routing (anti-enumeration).
      if (facebookDiagnosticId) {
        logFacebookOAuthDiagnostic(facebookDiagnosticId, "oauth_subject_missing", {
          case: "F",
          errorClass: "OAuthSignInFailedError",
          errorCode: OAUTH_SIGN_IN_FAILED_CODE,
        });
      }
      throw new OAuthSignInFailedError();
    }

    if (sessionUser.isActive !== true) {
      if (facebookDiagnosticId) {
        logFacebookOAuthDiagnostic(facebookDiagnosticId, "login_blocked", {
          case: "G",
          reason: "inactive_user",
          errorClass: "OAuthSignInFailedError",
          errorCode: OAUTH_SIGN_IN_FAILED_CODE,
        });
      }
      throw new OAuthSignInFailedError();
    }
    if (sessionUser.role === "SUPER_ADMIN") {
      if (facebookDiagnosticId) {
        logFacebookOAuthDiagnostic(facebookDiagnosticId, "login_blocked", {
          case: "G",
          reason: "super_admin",
          errorClass: "OAuthSignInFailedError",
          errorCode: OAUTH_SIGN_IN_FAILED_CODE,
        });
      }
      throw new OAuthSignInFailedError();
    }

    // Persist Apple display name only when first provided (rare after first authorize).
    if (verified.displayName) {
      const link = sessionUser.oauthAccounts.find((a) => a.provider === provider);
      if (link) {
        await prisma.oAuthAccount.updateMany({
          where: {
            userId: sessionUser.id,
            provider,
            subject: verified.subject,
            displayName: null,
          },
          data: { displayName: verified.displayName },
        });
      }
    }

    if (sessionUser.emailVerified !== true) {
      const bypassed = await applyEmailVerificationBypassIfEligible(sessionUser);
      if (!bypassed) {
        if (facebookDiagnosticId) {
          logFacebookOAuthDiagnostic(facebookDiagnosticId, "login_blocked", {
            case: "G",
            reason: "email_not_verified",
            errorClass: "EmailNotVerifiedLoginError",
          });
        }
        throw new EmailNotVerifiedLoginError();
      }
      sessionUser = await loadOAuthSessionUser(sessionUser.id);
      if (sessionUser.emailVerified !== true) {
        if (facebookDiagnosticId) {
          logFacebookOAuthDiagnostic(facebookDiagnosticId, "login_blocked", {
            case: "G",
            reason: "email_not_verified",
            errorClass: "EmailNotVerifiedLoginError",
          });
        }
        throw new EmailNotVerifiedLoginError();
      }
    }

    if (facebookDiagnosticId) {
      logFacebookOAuthDiagnostic(facebookDiagnosticId, "session_complete", {
        channel: "login",
      });
    }
    return completeOAuthSession(sessionUser, sessionUser, {
      role: sessionUser.role,
      provider,
      channel: "login",
    });
  }

  /** Sign up — requires email for all providers (Apple first auth usually includes it). */
  if (!verified.email) {
    if (provider === "facebook") {
      if (facebookDiagnosticId) {
        logFacebookOAuthDiagnostic(facebookDiagnosticId, "email_required", {
          case: "D",
          channel: "signup",
          errorClass: "OAuthEmailRequiredError",
          errorCode: OAUTH_EMAIL_REQUIRED_CODE,
        });
      }
      throw new OAuthEmailRequiredError();
    }
    throw new OAuthTokenVerificationError(
      provider,
      `${providerLabel(provider)} did not provide an email address required for signup.`,
    );
  }

  const email = normalizeLoginEmail(verified.email);

  const existing = await prisma.user.findUnique({
    where: { email },
    select: { id: true },
  });
  if (existing) {
    if (facebookDiagnosticId) {
      logFacebookOAuthDiagnostic(facebookDiagnosticId, "signup_blocked", {
        case: "E",
        reason: "email_already_registered",
        errorClass: "OAuthAccountExistsError",
        errorCode: OAUTH_SIGN_IN_FAILED_CODE,
      });
    }
    throw new OAuthAccountExistsError();
  }

  const subjectTaken = await prisma.oAuthAccount.findUnique({
    where: { provider_subject: { provider, subject: verified.subject } },
    select: { id: true },
  });
  if (subjectTaken) {
    if (facebookDiagnosticId) {
      logFacebookOAuthDiagnostic(facebookDiagnosticId, "signup_blocked", {
        case: "E",
        reason: "oauth_subject_taken",
        errorClass: "OAuthSignInFailedError",
        errorCode: OAUTH_SIGN_IN_FAILED_CODE,
      });
    }
    throw new OAuthSignInFailedError();
  }

  const intendedRole = body.intendedRole;
  if (intendedRole === "SUPER_ADMIN") {
    throw new Error("Platform admin sign-in is not available with social login.");
  }

  const inviteCode = body.inviteCode?.trim();
  const displayName =
    body.name?.trim() || verified.displayName || email.split("@")[0] || "User";

  // Identity principle: invitation authorizes employment; OAuth never creates employment alone.
  if (inviteCode) {
    if (intendedRole === "MANAGER") {
      throw new Error(
        "Invite codes complete employee invitations only. Create a business account without an invite code.",
      );
    }
    await registerEmployeeWithInvite({
      inviteCode,
      email,
      name: displayName,
      passwordHash: null,
      emailVerified: true,
      preferredLocale,
      oauthProvider: provider,
      oauthSubject: verified.subject,
      oauthDisplayName: verified.displayName,
      activationStatus: "active",
      registrationChannel: "oauth",
    });

    const full = await prisma.user.findUnique({
      where: { email },
      include: userIncludeForOAuth,
    });
    if (!full) throw new Error("Registration failed");

    return completeOAuthSession(full, full, {
      role: full.role,
      provider,
      channel: "employee_invite",
    });
  }

  if (intendedRole === "MANAGER") {
    const legalSnapshot = await requireMerchantLegalSnapshot(
      body.merchantLegalAccepted,
      body.locale ?? opts?.acceptLanguage?.slice(0, 2),
    );
    const businessName = body.businessName?.trim();
    const businessType = body.businessType?.trim();
    const location = body.location?.trim();
    const bizName = businessName || `${displayName}'s venue`;
    const slug = await generateUniqueBusinessSlugForName(bizName);

    const created = await prisma.$transaction(
      async (tx) => {
        const user = await tx.user.create({
          data: {
            email,
            passwordHash: null,
            role: "MANAGER",
            isPlatformAdmin: false,
            emailVerified: true,
            preferredLocale,
            business: {
              create: {
                name: bizName,
                slug,
                businessType: businessType || null,
                location: location || null,
              },
            },
            oauthAccounts: {
              create: {
                provider,
                subject: verified.subject,
                emailAtLink: email,
                displayName: verified.displayName,
              },
            },
          },
          include: userIncludeForOAuth,
        });

        console.info(
          "[oauth] USER_CREATED",
          JSON.stringify({ userId: user.id, provider }),
        );

        const businessId = user.business?.id;
        if (!businessId) {
          throw new Error("Business creation failed during OAuth signup.");
        }

        await recordMerchantLegalAcceptance({
          userId: user.id,
          businessId,
          snapshot: legalSnapshot,
          context: MERCHANT_LEGAL_ACCEPTANCE_CONTEXT.oauth_signup,
          tx,
        });

        if (isSubscriptionBasicDefaultEnabled()) {
          const provision = await provisionInternalBasicSubscription(businessId, {
            source: "oauth_signup",
            tx,
          });
          console.info(
            "[oauth] BASIC_SUBSCRIPTION_CREATED",
            JSON.stringify({
              businessId,
              subscriptionId: provision.subscriptionId,
              created: provision.created,
              skipped: provision.skipped,
            }),
          );
        }

        return user;
      },
      { maxWait: 10_000, timeout: 30_000 },
    ).catch(async (err: unknown) => {
      // Two sign-ups at once (double tap, retry): the unique email / Google subject lets one win.
      if ((err as { code?: unknown })?.code === "P2002") {
        const winner = await prisma.user.findUnique({ where: { email }, select: { id: true } });
        if (winner) throw new OAuthAccountExistsError();
      }
      throw err;
    });

    scheduleWelcomeEmailBestEffort({
      userId: created.id,
      email: created.email,
      explicitLocale: body.locale ?? null,
      storedLocale: created.preferredLocale,
      acceptLanguage: opts?.acceptLanguage ?? null,
      logContext: "oauth_manager_signup",
    });

    return completeOAuthSession(created, created, {
      role: created.role,
      provider,
      businessId: created.business?.id ?? null,
    });
  }

  if (intendedRole === "EMPLOYEE") {
    throw new Error(
      "Employees join via invitation. Provide a valid invite code to complete activation.",
    );
  }

  throw new Error("intendedRole is required and must be 'MANAGER', 'EMPLOYEE', or 'SUPER_ADMIN'");
}

/**
 * Accounts that may never link a social provider (inactive, platform admins, walkthrough demo).
 * Checked before the step-up as well, so these accounts get their own answer without being asked
 * for a password first.
 */
export async function assertOAuthLinkEligible(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, isActive: true, email: true, preferredLocale: true, isPlatformAdmin: true },
  });
  if (!user || user.isActive !== true) {
    throw new Error("Authentication required");
  }
  if (user.role === "SUPER_ADMIN" || user.isPlatformAdmin === true) {
    throw new Error("Platform admin accounts cannot link social providers.");
  }
  if (isWalkthroughDemoAccount(user.email)) {
    throw new OAuthDemoAccountLinkForbiddenError();
  }
  return user;
}

/** Authenticated Settings: link a provider to the current user. */
export async function linkOAuthProviderForUser(
  userId: string,
  providerRaw: string,
  idToken: string,
): Promise<{ provider: OAuthProviderId; linked: true }> {
  if (!isOAuthProviderId(providerRaw)) {
    throw new Error("Unsupported OAuth provider. Use google, apple, or facebook.");
  }
  const provider = providerRaw;
  const token = idToken?.trim();
  if (!token) throw new Error("idToken is required");

  const user = await assertOAuthLinkEligible(userId);

  const verified = await verifyOAuthIdentity(provider, token);
  if (provider === "facebook" && !verified.email) {
    // Linking FB without email is allowed if we already know the CareTip email — still store subject.
  }

  const existingSubject = await prisma.oAuthAccount.findUnique({
    where: { provider_subject: { provider, subject: verified.subject } },
  });
  if (existingSubject && existingSubject.userId !== userId) {
    throw new Error(AUTH_OAUTH_LINK_FAILED_MESSAGE);
  }
  if (existingSubject && existingSubject.userId === userId) {
    return { provider, linked: true };
  }

  const existingProvider = await prisma.oAuthAccount.findUnique({
    where: { userId_provider: { userId, provider } },
  });
  if (existingProvider) {
    throw new Error(`This account already has ${providerLabel(provider)} linked.`);
  }

  let row: { id: string };
  try {
    row = await createOAuthAccountRow({ userId, identity: verified });
  } catch (e) {
    // Lost a race to another account or a second link of this provider (unique constraints).
    if (e && typeof e === "object" && (e as { code?: string }).code === "P2002") {
      throw new Error(AUTH_OAUTH_LINK_FAILED_MESSAGE);
    }
    throw e;
  }
  await completeOAuthLinkOrRollBack({ userId, email: user.email, locale: user.preferredLocale, provider, rowId: row.id });
  return { provider, linked: true };
}

export class OAuthLinkNotificationError extends Error {
  readonly code = "OAUTH_LINK_NOTIFICATION_FAILED";
  constructor() {
    super("We couldn't confirm this change by email, so nothing was linked. Please try again later.");
  }
}

/**
 * A new sign-in method only stays when it is audited and the owner is told (F-03). Otherwise the row
 * is removed again, so a failed notification never leaves a silent extra way into the account.
 */
async function completeOAuthLinkOrRollBack(input: {
  userId: string;
  email: string;
  locale: string | null;
  provider: OAuthProviderId;
  rowId: string;
}): Promise<void> {
  const rollBack = async (reason: string) => {
    await prisma.oAuthAccount.deleteMany({ where: { id: input.rowId, userId: input.userId } });
    await writeAuditLog({
      userId: input.userId,
      action: "auth.oauth.link_rolled_back",
      metadata: JSON.stringify({ provider: input.provider, reason }),
    });
  };
  try {
    await writeAuditLogStrict({
      userId: input.userId,
      action: "auth.oauth.linked",
      metadata: JSON.stringify({ provider: input.provider }),
    });
  } catch (e) {
    await rollBack("audit_unavailable");
    throw e;
  }
  const sent = await sendSignInMethodSecurityEmail("oauth_linked", input.email, input.locale);
  const emailOff = sent === "not_configured" && process.env.NODE_ENV !== "production";
  if (sent !== "sent" && !emailOff) {
    await rollBack(sent === "not_configured" ? "email_not_configured" : "notification_failed");
    throw new OAuthLinkNotificationError();
  }
}

/** Authenticated Settings: unlink a provider without orphaning the account. */
export async function unlinkOAuthProviderForUser(
  userId: string,
  providerRaw: string,
): Promise<{ provider: OAuthProviderId; unlinked: true }> {
  if (!isOAuthProviderId(providerRaw)) {
    throw new Error("Unsupported OAuth provider. Use google, apple, or facebook.");
  }
  const provider = providerRaw;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      passwordHash: true,
      oauthAccounts: { select: { id: true, provider: true } },
    },
  });
  if (!user) throw new Error("Authentication required");

  const link = user.oauthAccounts.find((a) => a.provider === provider);
  if (!link) {
    throw new Error(`${providerLabel(provider)} is not linked to this account.`);
  }

  const hasPassword = Boolean(user.passwordHash);
  const otherLinks = user.oauthAccounts.filter((a) => a.provider !== provider).length;
  if (!hasPassword && otherLinks === 0) {
    throw new Error(
      "Cannot unlink your only sign-in method. Add a password or another provider first.",
    );
  }

  await prisma.oAuthAccount.delete({ where: { id: link.id } });
  await writeAuditLog({ userId, action: "auth.oauth.unlinked", metadata: JSON.stringify({ provider }) });
  // Removing a method never weakens access, so a failed email is recorded rather than undone.
  const owner = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, preferredLocale: true } });
  if (owner) {
    const sent = await sendSignInMethodSecurityEmail("oauth_unlinked", owner.email, owner.preferredLocale);
    if (sent === "failed") {
      await writeAuditLog({ userId, action: "auth.oauth.unlink_notification_failed", metadata: JSON.stringify({ provider }) });
    }
  }
  return { provider, unlinked: true };
}

export async function listLinkedOAuthProvidersForUser(userId: string): Promise<
  Array<{ provider: OAuthProviderId; emailAtLink: string | null; linkedAt: string }>
> {
  const rows = await prisma.oAuthAccount.findMany({
    where: { userId },
    select: { provider: true, emailAtLink: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  return rows
    .filter((r): r is typeof r & { provider: OAuthProviderId } => isOAuthProviderId(r.provider))
    .map((r) => ({
      provider: r.provider,
      emailAtLink: r.emailAtLink,
      linkedAt: r.createdAt.toISOString(),
    }));
}

export async function userHasPasswordOrOAuth(userId: string): Promise<{
  hasPassword: boolean;
  providers: OAuthProviderId[];
}> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      passwordHash: true,
      oauthAccounts: { select: { provider: true } },
    },
  });
  return {
    hasPassword: Boolean(user?.passwordHash),
    providers: (user?.oauthAccounts ?? [])
      .map((a) => a.provider)
      .filter(isOAuthProviderId),
  };
}
