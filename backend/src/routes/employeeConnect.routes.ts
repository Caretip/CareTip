import { Router } from "express";
import { Role } from "@prisma/client";
import { authMiddleware, requireRole, requireVerifiedEmail } from "../middleware/auth.middleware.js";
import * as employeeConnectController from "../controllers/employeeConnect.controller.js";
import * as participantDisputesController from "../controllers/participantDisputes.controller.js";
import { requestTiming, timingMark } from "../lib/requestTiming.js";

const router = Router();

/** Timed (Server-Timing + [perf] log): "auth" = auth middleware chain; Stripe calls recorded automatically. */
const employeeConnect = [
  requestTiming(),
  authMiddleware,
  requireVerifiedEmail,
  requireRole(Role.EMPLOYEE),
  timingMark("auth"),
] as const;

router.get("/employee-connect/status", ...employeeConnect, employeeConnectController.getMyEmployeeConnectStatus);
router.get("/employee-connect/disputes", ...employeeConnect, participantDisputesController.getMyEmployeeDisputes);
router.get(
  "/employee-connect/payables",
  ...employeeConnect,
  employeeConnectController.getMyEmployeePayableActivity,
);
router.post(
  "/employee-connect/account-link",
  ...employeeConnect,
  employeeConnectController.postMyEmployeeConnectAccountLink,
);
router.post(
  "/employee-connect/login-link",
  ...employeeConnect,
  employeeConnectController.postMyEmployeeConnectLoginLink,
);
router.get(
  "/employee-connect/instant-payout",
  ...employeeConnect,
  employeeConnectController.getMyEmployeeInstantPayout,
);
router.get(
  "/employee-connect/pending-releases",
  ...employeeConnect,
  employeeConnectController.getMyEmployeePendingReleases,
);
router.post(
  "/employee-connect/instant-payout",
  ...employeeConnect,
  employeeConnectController.postMyEmployeeInstantPayout,
);
router.get(
  "/employee-connect/stripe-payouts",
  ...employeeConnect,
  employeeConnectController.getMyEmployeeStripeBankPayouts,
);
router.get(
  "/employee-connect/bank-payout-schedule",
  ...employeeConnect,
  employeeConnectController.getMyEmployeeBankPayoutSchedule,
);
router.patch(
  "/employee-connect/bank-payout-schedule",
  ...employeeConnect,
  employeeConnectController.patchMyEmployeeBankPayoutSchedule,
);
router.get(
  "/employee-connect/analytics",
  ...employeeConnect,
  employeeConnectController.getMyEmployeeAnalytics,
);
router.get(
  "/employee-connect/analytics/stripe",
  ...employeeConnect,
  employeeConnectController.getMyEmployeeAnalyticsStripe,
);
router.get(
  "/employee-connect/analytics/transfer-status",
  ...employeeConnect,
  employeeConnectController.getMyEmployeeTransferStatus,
);

export default router;
