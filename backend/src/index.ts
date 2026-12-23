// Load env FIRST so DATABASE_URL exists before any Prisma import (see ./loadEnv.js for merge order).
import "dotenv/config";
import "./loadEnv.js";
import { initSentry } from "./instrument/sentry.js";
import { startShortLivedCacheMaintenance } from "./utils/shortLivedCache.js";
import { logBillingConfigurationDiagnostics } from "./config/billingConfigurationDiagnostics.js";

initSentry();
logBillingConfigurationDiagnostics();
startShortLivedCacheMaintenance();

import { createServer } from "http";
import { join } from "path";
import express from "express";
import "express-async-errors";
import cors from "cors";
import { corsMiddlewareOptions } from "./config/cors.js";
import { Role } from "@prisma/client";
import { prisma } from "./prisma.js";
import { authMiddleware, requireRole, requireVerifiedEmail } from "./middleware/auth.middleware.js";
import { requireCompletedOnboarding } from "./middleware/requireCompletedOnboarding.middleware.js";
import * as businessController from "./controllers/business.controller.js";
import authRoutes from "./routes/auth.routes.js";
import businessRoutes from "./routes/business.routes.js";
import employeeRoutes from "./routes/employee.routes.js";
import goalsRoutes from "./routes/goals.routes.js";
import staffRoutes from "./routes/staff.routes.js";
import tipsRoutes from "./routes/tips.routes.js";
import transactionsRoutes from "./routes/transactions.routes.js";
import locationsRoutes from "./routes/locations.routes.js";
import tablesRoutes from "./routes/tables.routes.js";
import tippingContextRoutes from "./routes/tippingContext.routes.js";
import qrScanRoutes from "./routes/qrScan.routes.js";
import platformRoutes from "./routes/platform.routes.js";
import stripeWebhookRoutes from "./webhooks/stripe.webhook.js";
import paymentRoutes from "./routes/payment.routes.js";
import feedbackRoutes from "./routes/feedback.routes.js";
import productReviewRoutes from "./routes/productReview.routes.js";
import mediaRoutes from "./routes/media.routes.js";
import testRoutes from "./routes/test.routes.js";
import meRoutes from "./routes/settings.routes.js";
import billingRoutes from "./routes/billing.routes.js";
import connectRoutes from "./routes/connect.routes.js";
import employeeConnectRoutes from "./routes/employeeConnect.routes.js";
import mobileRoutes from "./routes/mobile.routes.js";
import pushRoutes from "./routes/push.routes.js";
import notificationsRoutes from "./routes/notifications.routes.js";
import commercialRoutes from "./routes/commercial.routes.js";
import supportTicketRoutes from "./routes/supportTicket.routes.js";
import physicalQrRoutes from "./routes/physicalQr.routes.js";
import landingAiRoutes from "./routes/landingAi.routes.js";
import leadRoutes from "./routes/lead.routes.js";
import legalRoutes from "./routes/legal.routes.js";
import { initSocketServer } from "./socket/socketServer.js";
import { applyHttpServerTimeouts } from "./lib/httpServerTimeouts.js";
import { httpErrorRateMonitor } from "./lib/httpErrorRateMonitor.js";
import { legacyHostMonitor } from "./lib/legacyHostMonitor.js";
import { configureOriginProtection, describeOriginProtection, originProtectionMiddleware } from "./lib/originProtection.js";
import { installProcessErrorHandlers } from "./lib/processErrorHandlers.js";
import { errorHandler } from "./middleware/errorHandler.middleware.js";
import { requestIdMiddleware } from "./middleware/requestId.middleware.js";
import { jsonParseErrorHandler } from "./middleware/jsonParseError.middleware.js";
import { getImageUploadStorageDiagnostics } from "./services/upload.service.js";
import { blockSensitiveStaticUploadPaths } from "./middleware/blockSensitiveStaticUploads.middleware.js";
import {
  ensureSupabaseStorageBucketReady,
  ensureSupabaseKycBucketReady,
  isSupabaseStorageConfigured,
} from "./lib/supabaseStorageClient.js";
import {
  assertProductionEmailEnv,
  getEmailHealthDiagnostics,
} from "./config/emailEnv.js";
import { getObservabilityHealthDiagnostics } from "./config/observabilityEnv.js";
import { securityHeadersMiddleware } from "./middleware/securityHeaders.middleware.js";
import { authenticatedApiRateLimit, teamStripeReminderRateLimit } from "./middleware/securityRateLimit.middleware.js";
import { configureTrustProxy, noteForwardedChain, describeProxyChain } from "./lib/clientIp.js";
import { startNotificationWorker, stopNotificationWorker } from "./services/notifications/notificationWorker.js";
import { startRefreshTokenCleanup, stopRefreshTokenCleanup } from "./services/refreshTokenCleanup.service.js";
import { closeSocketServer, socketAdapterReady } from "./socket/socketServer.js";
import { closeRateLimitStore, warmRateLimitStore } from "./utils/rateLimitStore.js";
import { checkPersistentRedisOutage, getRedisHealthSnapshot } from "./lib/redisHealth.js";
import { isProcessDraining, markProcessDraining, shutdownDrainMs } from "./lib/processLifecycle.js";
import { safeSecretEqual } from "./lib/safeCompare.js";
import { mfaKeyFingerprint } from "./lib/mfaSecretCrypto.js";
import { reviewProductionConfig } from "./config/productionConfig.js";
import socketRoutes from "./routes/socket.routes.js";
import internalJobsRoutes from "./routes/internalJobs.routes.js";
import * as healthController from "./controllers/health.controller.js";

/** Optional so a checkout that has not reinstalled yet still starts. */
async function enableResponseCompression(target: express.Express): Promise<void> {
  const moduleName: string = "compression";
  const loaded = (await import(moduleName).catch(() => null)) as { default: (o?: { threshold?: number }) => express.RequestHandler } | null;
  if (loaded) target.use(loaded.default({ threshold: 1024 }));
}

const app = express();
const PORT = process.env.PORT ?? 3001;

app.disable("x-powered-by");

configureTrustProxy(app);

// Cloudflare origin protection (ORIGIN_PROTECTION_MODE off|report|enforce; default off). An unsafe
// enforcement configuration stops startup here, before the server listens.
{
  const originProtection = configureOriginProtection();
  for (const warning of originProtection.warnings) console.warn(`[config] ${warning}`);
  if (originProtection.fatal.length > 0) {
    for (const problem of originProtection.fatal) console.error(`FATAL: ${problem}`);
    process.exit(1);
  }
  console.info(describeOriginProtection(originProtection));
}

app.use(requestIdMiddleware);
app.use(httpErrorRateMonitor);
// Counts traffic still arriving on the Render-generated hostname (retirement measurement, no PII).
app.use(legacyHostMonitor);
app.use(securityHeadersMiddleware);
// Before webhooks, CORS, body parsing, rate limits and routes: a rejected direct-origin request costs
// nothing beyond this check. Socket.IO applies the same decision in its allowRequest hook.
app.use(originProtectionMiddleware);

async function assertEnvForAuth(): Promise<void> {
  const configReview = reviewProductionConfig();
  for (const warning of configReview.warnings) console.warn(`[config] ${warning}`);
  const mfaKeyId = mfaKeyFingerprint();
  if (mfaKeyId) console.info(`[config] MFA key fingerprint ${mfaKeyId}`);
  if (configReview.fatal.length > 0) {
    for (const problem of configReview.fatal) console.error(`FATAL: ${problem}`);
    process.exit(1);
  }
  const jwt = process.env.JWT_SECRET?.trim();
  if (!jwt) {
    console.error(
      "FATAL: JWT_SECRET is missing or empty. Generate one with: node -e \"console.log(require('crypto').randomBytes(48).toString('base64url'))\" and set it in backend/.env."
    );
    process.exit(1);
  }
  try {
    await prisma.$connect();
  } catch (e) {
    const errObj = e && typeof e === "object" ? (e as { code?: string; errorCode?: string }) : null;
    const code = String(errObj?.errorCode ?? errObj?.code ?? "");
    const hint =
      code === "P1001"
        ? " Check **Session pooler** URL (port **5432**), Supabase project **not paused**, firewall/VPN allows **outbound 5432**, password correct. Copy URL from Supabase → Connect → **Session mode**."
        : code === "P1000"
          ? " **Wrong password or bad URL.** User must be `postgres.PROJECT_REF` for the pooler. No empty password between `:` and `@`. Copy from Supabase → Connect → Session pooler. Reset DB password under Project Settings → Database if needed."
          : "";
    console.error(
      `FATAL: Cannot connect to PostgreSQL.${hint} Check .env and that the database is reachable.`,
      e,
    );
    process.exit(1);
  }
  const googleAudiences =
    process.env.GOOGLE_CLIENT_IDS?.split(",")
      .map((s) => s.trim())
      .filter(Boolean) ??
    [];
  const googleClientId =
    googleAudiences[0] ||
    process.env.GOOGLE_CLIENT_ID?.trim() ||
    process.env.VITE_GOOGLE_CLIENT_ID?.trim();
  if (!googleClientId) {
    console.warn(
      "[auth] GOOGLE_CLIENT_ID is not set — POST /api/auth/oauth will return 503 for Google sign-in.",
    );
  } else {
    const suffixes = (googleAudiences.length > 0
      ? googleAudiences
      : [googleClientId]
    ).map((id) => `…${id.slice(-24)}`);
    console.log(`[auth] Google OAuth audience(s): ${suffixes.join(", ")}`);
  }

  assertProductionEmailEnv();

  // Do not $disconnect — shared prisma singleton is used for the whole process.
}

// Webhook must use raw body for Stripe signature verification
app.use("/api/webhook", express.raw({ type: "application/json" }), stripeWebhookRoutes);
app.use("/api/webhooks", express.raw({ type: "application/json" }), stripeWebhookRoutes);

app.use(cors(corsMiddlewareOptions));
await enableResponseCompression(app);
app.use(
  express.json({
    verify(req, _res, buf) {
      if (buf.length > 0 && buf.length <= 4096) {
        (req as import("express").Request & { _rawJsonBody?: string })._rawJsonBody = buf.toString("utf8");
      }
    },
  }),
);
app.use(express.urlencoded({ extended: false, limit: "32kb" }));
app.use(jsonParseErrorHandler);

/** Public probes — no auth; mounted before broad /api rate limit. */
app.get("/api/health", healthController.getApiHealth);
app.get("/favicon.ico", (_req, res) => {
  res.status(204).end();
});
/** Optional Apple domain verification file for Sign in with Apple (Services ID Return URL host). */
app.get("/.well-known/apple-developer-domain-association.txt", (_req, res) => {
  const content = process.env.APPLE_DOMAIN_ASSOCIATION_CONTENT?.trim();
  if (!content) {
    res.status(404).end();
    return;
  }
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.send(content);
});

app.use("/api", (req, _res, next) => {
  noteForwardedChain(req);
  next();
});
app.use("/api", authenticatedApiRateLimit);

app.use("/uploads", blockSensitiveStaticUploadPaths);
app.use(
  "/uploads",
  express.static(join(process.cwd(), "uploads"), {
    maxAge: process.env.NODE_ENV === "production" ? 86400000 : 0,
    immutable: false,
    setHeaders(res, filePath) {
      if (/\.(png|jpe?g|gif|webp|avif|svg|ico)$/i.test(filePath)) {
        res.setHeader("Cache-Control", "public, max-age=86400");
      }
    },
  }),
);

if (process.env.NODE_ENV !== "production" && !process.env.RENDER) {
  app.use("/api/test", testRoutes);
}
app.use("/api/auth", authRoutes);
app.use("/api/mobile", mobileRoutes);
app.use("/api/me", meRoutes);
app.use("/api/me", billingRoutes);
app.use("/api/me", connectRoutes);
app.use("/api/me", employeeConnectRoutes);
app.use("/api/me/notifications", notificationsRoutes);
/** Registered on the app (not the sub-router) so `/me/stats` is never interpreted as `/:businessId`. */
app.get(
  "/api/business/me/stats",
  authMiddleware,
  requireVerifiedEmail,
  requireRole(Role.MANAGER),
  requireCompletedOnboarding,
  businessController.getMyStats
);
/** Remind team members without a ready Stripe account (inbox + push, max once per employee per 24 h). */
app.post(
  "/api/business/me/team/stripe-connect-reminders",
  authMiddleware,
  requireVerifiedEmail,
  requireRole(Role.MANAGER),
  requireCompletedOnboarding,
  teamStripeReminderRateLimit,
  businessController.postTeamStripeConnectReminders
);
app.get(
  "/api/business/qr-analytics",
  authMiddleware,
  requireVerifiedEmail,
  requireRole(Role.MANAGER),
  requireCompletedOnboarding,
  businessController.getMyQrAnalytics
);
app.use("/api/business/physical-qr", physicalQrRoutes);
app.use("/api/business", businessRoutes);
app.use("/api/business/commercial", commercialRoutes);
app.use("/api/business/support", supportTicketRoutes);
app.use("/api/employees", employeeRoutes);
app.use("/api/goals", goalsRoutes);
app.use("/api/staff", staffRoutes);
app.use("/api/tips", tipsRoutes);
app.use("/api/transactions", transactionsRoutes);
app.use("/api/locations", locationsRoutes);
app.use("/api/tables", tablesRoutes);
app.use("/api/tipping-context", tippingContextRoutes);
app.use("/api/qr", qrScanRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/feedback", feedbackRoutes);
app.use("/api/product-reviews", productReviewRoutes);
app.use("/api/landing-ai", landingAiRoutes);
app.use("/api/leads", leadRoutes);
app.use("/api/legal", legalRoutes);
app.use("/api/socket", socketRoutes);
app.use("/api/platform", platformRoutes);
app.use("/api/media", mediaRoutes);
app.use("/api/push", pushRoutes);
app.use("/api/internal/jobs", internalJobsRoutes);
/** Alias for SuperAdmin clients (same handlers as `/api/platform`). */
app.use("/api/admin", platformRoutes);

app.get("/health", (req, res) => {
  const isProd = process.env.NODE_ENV === "production";
  const secret = process.env.HEALTH_CHECK_SECRET?.trim();
  const detailed =
    !isProd ||
    (Boolean(secret) && safeSecretEqual(req.get("x-health-secret"), secret));

  if (!detailed) {
    return res.json({ status: "ok" });
  }

  const email = getEmailHealthDiagnostics();
  const observability = getObservabilityHealthDiagnostics();
  const uploads = getImageUploadStorageDiagnostics();
  const ok = !isProd || email.configured;
  return res.status(ok ? 200 : 503).json({
    status: ok ? "ok" : "degraded",
    email,
    observability,
    uploads,
    redis: getRedisHealthSnapshot(),
    instance: process.env.RENDER_INSTANCE_ID?.trim() || "local",
    // Measure the real proxy chain (prefixes only) before changing TRUST_PROXY_* or adding a CDN.
    proxy: describeProxyChain(req),
  });
});

/** API-only root — no SPA; points clients to health + API prefixes. */
app.get("/", (_req, res) => {
  res.json({
    name: "CareTip API",
    status: "ok",
    health: "/api/health",
    message: "API-only backend. Use the CareTip web or mobile client.",
  });
});

app.use((req, res) => {
  res.status(404).json({
    message: `Cannot ${req.method} ${req.originalUrl}`,
  });
});

app.use(errorHandler);

installProcessErrorHandlers();
const httpServer = createServer(app);
applyHttpServerTimeouts(httpServer);
initSocketServer(httpServer, app);

const SHUTDOWN_DRAIN_MS = shutdownDrainMs();
const REDIS_HEALTH_CHECK_INTERVAL_MS = 60_000;
/** Startup never waits longer than this for Redis; it is reported and retried, not required. */
const REDIS_STARTUP_WAIT_MS = 6_000;
let redisHealthTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Stop taking work, let requests in progress finish, then release Redis and the database.
 * Health reports 503 from the first moment, and the process exits after SHUTDOWN_DRAIN_MS at the
 * latest, so a deploy can never hang on a stuck request.
 */
function shutdownGracefully(signal: string): void {
  if (isProcessDraining()) return;
  markProcessDraining();
  console.info(`[server] ${signal}: draining (up to ${SHUTDOWN_DRAIN_MS}ms)`);
  if (redisHealthTimer) clearInterval(redisHealthTimer);
  stopNotificationWorker();
  stopRefreshTokenCleanup();
  void import("./services/notifications/businessStripeConnectReminder.service.js").then(
    ({ stopBusinessStripeReminderSweep }) => stopBusinessStripeReminderSweep(),
  );
  void import("./services/internalJobHealth.service.js").then(({ stopJobHealthWatchdog }) => stopJobHealthWatchdog());
  let finished = false;
  const finish = (reason: string) => {
    if (finished) return;
    finished = true;
    console.info(`[server] shutdown: ${reason}`);
    void Promise.allSettled([closeRateLimitStore(), prisma.$disconnect()]).finally(() => process.exit(0));
  };
  const forced = setTimeout(() => finish("drain timeout reached, exiting with requests still open"), SHUTDOWN_DRAIN_MS);
  forced.unref();
  // Socket.IO closes the HTTP listener too; its callback runs once every open request has ended.
  httpServer.once("close", () => {
    clearTimeout(forced);
    finish("all requests finished");
  });
  void closeSocketServer()
    .catch(() => undefined)
    .finally(() => {
      if (httpServer.listening) httpServer.close();
    });
}
process.once("SIGTERM", () => shutdownGracefully("SIGTERM"));
process.once("SIGINT", () => shutdownGracefully("SIGINT"));

async function waitForRedisBeforeListening(): Promise<void> {
  await Promise.race([
    Promise.allSettled([socketAdapterReady(), warmRateLimitStore()]),
    new Promise((resolve) => setTimeout(resolve, REDIS_STARTUP_WAIT_MS).unref()),
  ]);
  redisHealthTimer = setInterval(() => {
    checkPersistentRedisOutage();
    // Reconnects the rate-limit store after an outage even when no limited request arrives.
    void warmRateLimitStore().catch(() => undefined);
  }, REDIS_HEALTH_CHECK_INTERVAL_MS);
  redisHealthTimer.unref();
}

void assertEnvForAuth().then(waitForRedisBeforeListening).then(() => {
  httpServer.listen(PORT, () => {
    console.log(`Caretip API running on http://localhost:${PORT}`);
    // Production only by default (see notificationWorker.ts); claims are safe across instances.
    startNotificationWorker();
    // Production only by default: deletes refresh tokens that can never be accepted again (6-hourly, batched).
    startRefreshTokenCleanup();
    // Production only by default: inbox + push "connect Stripe" reminder to venues every 3 days until ready.
    void import("./services/notifications/businessStripeConnectReminder.service.js").then(
      ({ startBusinessStripeReminderSweep }) => startBusinessStripeReminderSweep(),
    );
    // Production only by default: alerts once a day per financial job whose cron stopped or fails.
    void import("./services/internalJobHealth.service.js").then(({ startJobHealthWatchdog }) => startJobHealthWatchdog());
    // Non-financial raw SQL still compares bound dates with `timestamp` columns and is only correct
    // when the database session TimeZone is UTC (the Supabase default). Make a drift visible.
    void import("./lib/databaseSessionTimezone.js").then(({ warnIfDatabaseSessionNotUtc }) => warnIfDatabaseSessionNotUtc());
    const billingOn = process.env.SUBSCRIPTION_BILLING_ENABLED?.trim().toLowerCase();
    const billingEnabled =
      billingOn === "true" || billingOn === "1" || billingOn === "yes" || billingOn === "on";
    if (billingEnabled && !process.env.STRIPE_WEBHOOK_SECRET?.trim()) {
      console.warn(
        "[billing] SUBSCRIPTION_BILLING_ENABLED=true but STRIPE_WEBHOOK_SECRET is unset. " +
          "Stripe webhooks will not verify locally until you run `stripe listen` and set the secret. " +
          "Checkout return sync (/api/me/billing/sync-status) still activates mirrors from Stripe.",
      );
    }
    if (
      process.env.NODE_ENV === "production" &&
      process.env.RENDER &&
      !getImageUploadStorageDiagnostics().supabaseStorageConfigured
    ) {
      console.warn(
        "[upload] Render: Supabase Storage is not configured. Files in ./uploads are lost on redeploy and are not shared across multiple instances. Set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (see backend/.env.example) so logos and avatars use durable object storage.",
      );
    }
    if (isSupabaseStorageConfigured()) {
      void ensureSupabaseStorageBucketReady().catch((e) => {
        console.error("[upload] Supabase bucket startup check failed:", e instanceof Error ? e.message : e);
      });
      void ensureSupabaseKycBucketReady().catch((e) => {
        console.error("[upload] Supabase KYC bucket startup check failed:", e instanceof Error ? e.message : e);
      });
    }
  });
});
