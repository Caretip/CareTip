import type { Request, Response, NextFunction } from "express";

/**
 * Guard in front of `express.static(<cwd>/uploads)`, mounted at `/uploads` (F-04).
 *
 * The static handler decodes and normalises the path itself, so a check on the raw path can be
 * walked around (`/uploads/%6byc/...`, `/uploads//kyc/...`, `/UPLOADS/kyc/...`). This guard therefore
 * does the same work first and decides on the result:
 *
 * 1. decode once (malformed encoding, NUL, backslashes or any leftover `%` are refused);
 * 2. split into segments, dropping empty ones (`//`), refusing `.` and `..`;
 * 3. allow only the public media folders (avatars, business logos/banners, platform logos);
 * 4. hand the static handler exactly the normalised path it was checked on.
 *
 * KYC and verification files never live under a public folder: production keeps them in private
 * Supabase Storage behind authenticated `/api/media/secure-*`, and local disk copies under
 * `uploads/kyc` are never reachable here.
 */
const PUBLIC_MEDIA_ROOTS = new Set(["avatars", "businesses", "platform"]);
const SENSITIVE_SEGMENTS = new Set(["kyc", "platform-verification", "verification", "private"]);

/** Normalised `/...` path under /uploads when it may be served publicly, otherwise null. */
export function resolvePublicUploadPath(rawPathAfterMount: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathAfterMount);
  } catch {
    return null;
  }
  if (/[\0\\%]/.test(decoded)) return null;
  const segments = decoded.split("/").filter((s) => s.length > 0);
  if (segments.length < 2) return null;
  for (const segment of segments) {
    if (segment === "." || segment === "..") return null;
    if (SENSITIVE_SEGMENTS.has(segment.toLowerCase())) return null;
  }
  if (!PUBLIC_MEDIA_ROOTS.has(segments[0])) return null;
  // `uploads/platform/` only holds platform-set business logos (uploads/platform/businesses/<id>/...).
  if (segments[0] === "platform" && segments[1] !== "businesses") return null;
  return `/${segments.join("/")}`;
}

export function blockSensitiveStaticUploadPaths(req: Request, res: Response, next: NextFunction): void {
  const url = req.url ?? "/";
  const q = url.indexOf("?");
  const rawPath = q >= 0 ? url.slice(0, q) : url;
  const safe = resolvePublicUploadPath(rawPath);
  if (!safe) {
    res.status(404).json({ message: "Not found" });
    return;
  }
  req.url = safe + (q >= 0 ? url.slice(q) : "");
  next();
}
