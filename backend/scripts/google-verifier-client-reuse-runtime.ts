/**
 * R5: one Google verification client per process. Certificates are fetched once and reused until their
 * Cache-Control max-age expires; every security check still runs on every token. No network: tokens are
 * signed with a local RSA key served through the client's stubbed certificate transport.
 *
 *   npm run test:google-verifier-client-reuse   (from backend/)
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  __googleVerifierClientForTests,
  __resetGoogleVerifierClientForTests,
  OAuthTokenVerificationError,
  verifyGoogleIdentity,
} from "../src/services/oauth/googleVerifier.js";

const AUD = "caretip-test-client.apps.googleusercontent.com";
process.env.GOOGLE_CLIENT_IDS = AUD;

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { privateKey, publicPem: publicKey.export({ type: "spki", format: "pem" }).toString() };
}
const b64url = (v: Buffer | string) => Buffer.from(v).toString("base64url");

function token(opts: { key: KeyObject; kid: string; aud?: string; iss?: string; expOffset?: number; emailVerified?: boolean }) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: opts.kid };
  const payload = {
    iss: opts.iss ?? "https://accounts.google.com",
    aud: opts.aud ?? AUD,
    sub: "1234567890",
    email: "Staff.Member@Example.com",
    email_verified: opts.emailVerified ?? true,
    name: "Staff Member",
    iat: now - 10,
    exp: now + (opts.expOffset ?? 3600),
  };
  const signed = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${signed}.${b64url(sign("RSA-SHA256", Buffer.from(signed), opts.key))}`;
}

/** Stub the shared client's certificate transport; returns a fetch counter. */
function stubCerts(certs: () => Record<string, string>, maxAgeSeconds: number) {
  const state = { fetches: 0 };
  const client = __googleVerifierClientForTests() as unknown as { transporter: { request: (o: unknown) => Promise<unknown> } };
  client.transporter = {
    request: async () => {
      state.fetches += 1;
      return { data: certs(), headers: new Headers({ "cache-control": `public, max-age=${maxAgeSeconds}, must-revalidate, no-transform` }) };
    },
  };
  return state;
}

async function rejects(idToken: string): Promise<boolean> {
  try {
    await verifyGoogleIdentity(idToken);
    return false;
  } catch (err) {
    return err instanceof OAuthTokenVerificationError;
  }
}

async function main() {
  console.log("Google verifier: shared client (R5)");
  const k1 = keyPair();
  const k2 = keyPair();

  __resetGoogleVerifierClientForTests();
  const counter = stubCerts(() => ({ k1: k1.publicPem }), 3600);

  await check("same client instance on every call", () => {
    assert.equal(__googleVerifierClientForTests(), __googleVerifierClientForTests());
  });

  await check("three sign-ins: identities verified, certificates fetched once", async () => {
    for (let i = 0; i < 3; i++) {
      const id = await verifyGoogleIdentity(token({ key: k1.privateKey, kid: "k1" }));
      assert.equal(id.provider, "google");
      assert.equal(id.subject, "1234567890");
      assert.equal(id.email, "staff.member@example.com");
      assert.equal(id.emailVerified, true);
    }
    assert.equal(counter.fetches, 1);
  });

  await check("wrong audience is still rejected (cached certificates do not skip checks)", async () => {
    assert.equal(await rejects(token({ key: k1.privateKey, kid: "k1", aud: "someone-else.apps.googleusercontent.com" })), true);
  });
  await check("expired token is still rejected", async () => {
    assert.equal(await rejects(token({ key: k1.privateKey, kid: "k1", expOffset: -600 })), true);
  });
  await check("forged signature (other key, same kid) is still rejected", async () => {
    assert.equal(await rejects(token({ key: k2.privateKey, kid: "k1" })), true);
  });
  await check("wrong issuer is still rejected", async () => {
    assert.equal(await rejects(token({ key: k1.privateKey, kid: "k1", iss: "https://evil.example.com" })), true);
  });
  await check("unknown signing key is rejected", async () => {
    assert.equal(await rejects(token({ key: k2.privateKey, kid: "k-unknown" })), true);
  });
  await check("unverified Google email is reported as unverified (the service then refuses it)", async () => {
    const id = await verifyGoogleIdentity(token({ key: k1.privateKey, kid: "k1", emailVerified: false }));
    assert.equal(id.emailVerified, false);
  });
  await check("still one certificate fetch after all of the above", () => {
    assert.equal(counter.fetches, 1);
  });

  // Key rotation: certificates are refetched once Google's cache period ends.
  __resetGoogleVerifierClientForTests();
  let published: Record<string, string> = { k1: k1.publicPem };
  const short = stubCerts(() => published, 1);
  await check("rotation: after max-age, certificates are refetched and the new key is accepted", async () => {
    await verifyGoogleIdentity(token({ key: k1.privateKey, kid: "k1" }));
    assert.equal(short.fetches, 1);
    published = { k1: k1.publicPem, k2: k2.publicPem }; // Google publishes the next key
    await new Promise((r) => setTimeout(r, 1_200));
    const id = await verifyGoogleIdentity(token({ key: k2.privateKey, kid: "k2" }));
    assert.equal(id.subject, "1234567890");
    assert.equal(short.fetches, 2);
  });

  __resetGoogleVerifierClientForTests();
  console.log(`\n${passed} passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
