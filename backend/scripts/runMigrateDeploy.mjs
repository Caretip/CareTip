/**
 * Run `prisma migrate deploy` against Supabase using the Session pooler (5432).
 * Transaction pooler (6543) is unreliable for DDL and can hang.
 * Sets DATABASE_URL for the child process only; your .env can keep the 6543 app URL.
 *
 * FAIL-FAST (pre-release safeguard, 2026-12-03): `npm start` is
 * `node scripts/runMigrateDeploy.mjs && node dist/index.js`. If the migration fails this script
 * exits non-zero, so the API — and with it every in-process worker and scheduler — never starts.
 * Previously the API started anyway on a half-migrated schema (e.g. admin auth reading columns
 * that did not exist yet). On Render a deploy whose instance does not come up is marked failed
 * and the previous healthy instance keeps serving.
 */
import { execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.join(__dirname, "..");
const sessionUrl = execSync(`node "${path.join(__dirname, "sessionDatabaseUrl.mjs")}"`, {
  encoding: "utf8",
}).trim();
if (!sessionUrl) {
  console.error("Could not build session DATABASE_URL (see scripts/sessionDatabaseUrl.mjs).");
  process.exit(1);
}
try {
  execSync("npx prisma migrate deploy --schema=prisma/schema.prisma", {
    cwd: backendRoot,
    env: { ...process.env, DATABASE_URL: sessionUrl },
    stdio: "inherit",
  });
} catch (e) {
  console.error("");
  console.error("[migrate] FATAL: prisma migrate deploy failed. The API will NOT start (fail-fast).");
  console.error("[migrate] The previous deployment keeps serving if the platform preserves it.");
  console.error(
    "[migrate] Read the Prisma error above, fix or resolve the failed migration (https://pris.ly/d/migrate-resolve), then redeploy.",
  );
  console.error("[migrate] Exit status of prisma: " + (e && typeof e === "object" && "status" in e ? e.status : "unknown"));
  process.exit(1);
}
console.log("[migrate] prisma migrate deploy succeeded; starting the API.");
