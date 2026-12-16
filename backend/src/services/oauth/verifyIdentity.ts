import type { OAuthProviderId, VerifiedIdentity } from "./types.js";
import { verifyGoogleIdentity } from "./googleVerifier.js";
import { verifyAppleIdentity } from "./appleVerifier.js";
import { verifyFacebookIdentity } from "./facebookVerifier.js";

export type OAuthIdentityVerifyOptions = {
  facebookDiagnosticId?: string;
};

type IdentityVerifier = (provider: OAuthProviderId, idToken: string) => Promise<VerifiedIdentity>;
let verifierForTests: IdentityVerifier | null = null;

/** Tests only: stands in for the provider (no Google/Apple/Facebook call). Refused in production. */
export function __setOAuthIdentityVerifierForTests(fn: IdentityVerifier | null): void {
  if (process.env.NODE_ENV === "production") throw new Error("OAuth verifier override is not allowed in production");
  verifierForTests = fn;
}

export async function verifyOAuthIdentity(
  provider: OAuthProviderId,
  idToken: string,
  opts?: OAuthIdentityVerifyOptions,
): Promise<VerifiedIdentity> {
  if (verifierForTests && process.env.NODE_ENV !== "production") return verifierForTests(provider, idToken);
  switch (provider) {
    case "google":
      return verifyGoogleIdentity(idToken);
    case "apple":
      return verifyAppleIdentity(idToken);
    case "facebook":
      return verifyFacebookIdentity(
        idToken,
        opts?.facebookDiagnosticId
          ? { correlationId: opts.facebookDiagnosticId }
          : undefined,
      );
    default: {
      const _exhaustive: never = provider;
      throw new Error(`Unsupported OAuth provider: ${String(_exhaustive)}`);
    }
  }
}

export { isOAuthProviderId } from "./types.js";
export type { OAuthProviderId, VerifiedIdentity } from "./types.js";
export {
  OAuthTokenVerificationError,
  OAUTH_TOKEN_VERIFICATION_FAILED_CODE,
} from "./googleVerifier.js";
