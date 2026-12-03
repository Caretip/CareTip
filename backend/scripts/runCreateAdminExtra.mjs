/**
 * Same as createAdmin.js with ALLOW_MULTIPLE_SUPER_ADMINS=true, for every administrator after the first.
 * Usage (from backend/): npm run admin:create:extra -- <email>   — see docs/ops/add-platform-admin.md.
 * Runs tsx directly (no shell), so the arguments are never interpreted by a shell.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const backendRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const r = spawnSync(process.execPath, [tsxCli, "scripts/createAdmin.js", ...process.argv.slice(2)], {
  cwd: backendRoot,
  env: { ...process.env, ALLOW_MULTIPLE_SUPER_ADMINS: "true" },
  stdio: "inherit",
});
process.exit(r.status ?? 1);
