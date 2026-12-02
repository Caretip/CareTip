import { Router } from "express";
import { Role } from "@prisma/client";
import { authMiddleware, requireRole, requireVerifiedEmail } from "../middleware/auth.middleware.js";
import * as locationsController from "../controllers/locations.controller.js";
import { requireFeature } from "../services/subscriptionEntitlement.service.js";

const router = Router();

/**
 * Venue management is Pro (`locationQr`). Reads stay open so legacy rows on a Basic
 * business still label tips, staff and QR history; writes are gated. DELETE is gated
 * too: removing a location cascades to its tables, which would break printed table QRs.
 * requireFeature returns SUBSCRIPTION_REQUIRED (no plan) or PLAN_CAPABILITY_REQUIRED (Basic).
 */
const requireLocationManagement = requireFeature("locationQr");

router.get(
  "/",
  authMiddleware,
  requireVerifiedEmail,
  requireRole(Role.MANAGER),
  locationsController.listLocations,
);
router.post(
  "/",
  authMiddleware,
  requireVerifiedEmail,
  requireRole(Role.MANAGER),
  requireLocationManagement,
  locationsController.createLocation,
);
router.patch(
  "/:id",
  authMiddleware,
  requireVerifiedEmail,
  requireRole(Role.MANAGER),
  requireLocationManagement,
  locationsController.updateLocation,
);
router.delete(
  "/:id",
  authMiddleware,
  requireVerifiedEmail,
  requireRole(Role.MANAGER),
  requireLocationManagement,
  locationsController.deleteLocation,
);

export default router;
