/**
 * Refresh-token cleanup: deletes only rows that can never be accepted again, keeps everything that
 * refresh, grace recovery, reuse detection and session lists still need.
 *
 *   CARETIP_ISOLATED_POSTGRES_URL=… node scripts/safe-test.mjs test:refresh-token-cleanup
 */
import "dotenv/config";
import "../src/loadEnv.js";
import assert from "node:assert/strict";
import { Role } from "@prisma/client";
import { prisma } from "../src/prisma.js";
import {
  purgeExpiredRefreshTokens,
  refreshTokenCleanupCutoffs,
  refreshTokenCleanupEnabled,
} from "../src/services/refreshTokenCleanup.service.js";
import { refreshAbsoluteLifetimeMs } from "../src/services/refreshToken.service.js";

const DAY = 24 * 60 * 60 * 1000;
const suffix = `rtc_${Date.now()}`;
function pass(msg: string) {
  console.log(`  ✓ ${msg}`);
}

async function main() {
  console.log("refresh token cleanup");
  const now = new Date();
  const abs = refreshAbsoluteLifetimeMs();
  const user = await prisma.user.create({
    data: { email: `rtc-${suffix}@example.com`, role: Role.EMPLOYEE, updatedAt: now },
  });
  const mk = (id: string, d: { expiresAt: Date; createdAt: Date; sessionStartedAt?: Date | null; revokedAt?: Date | null; replacedByTokenId?: string | null }) =>
    prisma.refreshToken.create({
      data: {
        id: `${id}_${suffix}`,
        tokenHash: `${id}_${suffix}`,
        userId: user.id,
        expiresAt: d.expiresAt,
        createdAt: d.createdAt,
        sessionStartedAt: d.sessionStartedAt ?? null,
        revokedAt: d.revokedAt ?? null,
        replacedByTokenId: d.replacedByTokenId ?? null,
      },
    });
  const ago = (ms: number) => new Date(now.getTime() - ms);

  // Must be DELETED: expired > 1 day AND login older than absolute lifetime + 1 day.
  const oldHead = await mk("old_head", { expiresAt: ago(abs - 5 * DAY), createdAt: ago(abs + 10 * DAY), sessionStartedAt: ago(abs + 12 * DAY) });
  await mk("old_rotated", { expiresAt: ago(abs), createdAt: ago(abs + 20 * DAY), sessionStartedAt: ago(abs + 20 * DAY), revokedAt: ago(abs + 19 * DAY), replacedByTokenId: oldHead.id });
  await mk("old_legacy_no_start", { expiresAt: ago(abs), createdAt: ago(abs + 3 * DAY) }); // falls back to created_at

  // Must be KEPT:
  const active = await mk("active", { expiresAt: new Date(now.getTime() + 5 * DAY), createdAt: ago(2 * DAY), sessionStartedAt: ago(2 * DAY) });
  await mk("just_expired", { expiresAt: ago(2 * 60 * 60 * 1000), createdAt: ago(abs + 30 * DAY), sessionStartedAt: ago(abs + 30 * DAY) }); // expired < 1 day ago
  // Rotated + expired, but its login is inside the absolute lifetime: reuse detection can still fire for it.
  await mk("reuse_evidence", { expiresAt: ago(10 * DAY), createdAt: ago(20 * DAY), sessionStartedAt: ago(30 * DAY), revokedAt: ago(19 * DAY), replacedByTokenId: active.id });
  // Old row whose login started recently (re-login keeps its own start): kept.
  await mk("expired_recent_login", { expiresAt: ago(3 * DAY), createdAt: ago(abs + 5 * DAY), sessionStartedAt: ago(5 * DAY) });
  // Kept row pointing at a row that will be deleted: link must become NULL, row must stay.
  const pointer = await mk("pointer_to_deleted", { expiresAt: new Date(now.getTime() + DAY), createdAt: ago(DAY), sessionStartedAt: ago(DAY), revokedAt: ago(DAY), replacedByTokenId: oldHead.id });

  const before = await prisma.refreshToken.count({ where: { userId: user.id } });
  const result = await purgeExpiredRefreshTokens({ now });
  const left = await prisma.refreshToken.findMany({ where: { userId: user.id }, select: { id: true, replacedByTokenId: true } });
  const ids = new Set(left.map((r) => r.id.replace(`_${suffix}`, "")));

  assert.equal(before, 8);
  assert.equal(result.deleted, 3, JSON.stringify(result));
  for (const gone of ["old_head", "old_rotated", "old_legacy_no_start"]) assert.ok(!ids.has(gone), `${gone} deleted`);
  pass("deletes only rows expired > 1 day whose login is older than the absolute lifetime + 1 day");
  for (const kept of ["active", "just_expired", "reuse_evidence", "expired_recent_login", "pointer_to_deleted"]) assert.ok(ids.has(kept), `${kept} kept`);
  pass("keeps active, just-expired, reuse-detection evidence and recently started logins");
  const p = left.find((r) => r.id === pointer.id)!;
  assert.equal(p.replacedByTokenId, null, "link to a deleted row is cleared (FK SET NULL), row kept");
  pass("a kept row that pointed at a deleted row keeps existing; its link is cleared by the FK");

  const again = await purgeExpiredRefreshTokens({ now });
  assert.equal(again.deleted, 0);
  pass("idempotent: a second run deletes nothing");

  // Batching and the per-run cap.
  for (let i = 0; i < 7; i++) {
    await mk(`bulk_${i}`, { expiresAt: ago(abs), createdAt: ago(abs + 10 * DAY), sessionStartedAt: ago(abs + 10 * DAY) });
  }
  const capped = await purgeExpiredRefreshTokens({ now, batchSize: 2, maxBatches: 2 });
  assert.equal(capped.deleted, 4);
  assert.equal(capped.capped, true);
  const rest = await purgeExpiredRefreshTokens({ now, batchSize: 2, maxBatches: 10 });
  assert.equal(rest.deleted, 3);
  assert.equal(rest.capped, false);
  pass("batched with a per-run cap; the next run continues where it stopped");

  const cut = refreshTokenCleanupCutoffs(now);
  assert.equal(cut.expiredBefore.getTime(), now.getTime() - DAY);
  assert.equal(cut.sessionStartedBefore.getTime(), now.getTime() - abs - DAY);
  assert.equal(refreshTokenCleanupEnabled({ NODE_ENV: "development" } as NodeJS.ProcessEnv), false);
  assert.equal(refreshTokenCleanupEnabled({ NODE_ENV: "production" } as NodeJS.ProcessEnv), true);
  assert.equal(refreshTokenCleanupEnabled({ NODE_ENV: "production", REFRESH_TOKEN_CLEANUP_ENABLED: "false" } as NodeJS.ProcessEnv), false);
  assert.equal(refreshTokenCleanupEnabled({ NODE_ENV: "development", REFRESH_TOKEN_CLEANUP_ENABLED: "true" } as NodeJS.ProcessEnv), true);
  pass("off by default outside production; REFRESH_TOKEN_CLEANUP_ENABLED overrides");

  console.log("ALL PASS");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
