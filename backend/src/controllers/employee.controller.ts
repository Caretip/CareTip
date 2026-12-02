import type { Request, Response } from "express";
import { Role } from "@prisma/client";
import { prisma } from "../prisma.js";
import { PUBLIC_BUSINESS_WHERE } from "../lib/publicBusinessAvailability.js";
import * as employeeService from "../services/employee.service.js";
import * as businessService from "../services/business.service.js";
import { kycStatusToLegacyMirror } from "../lib/verificationWorkflow.js";
import {
  GO_LIVE_REQUIRED_CODE,
  GO_LIVE_REQUIRED_MESSAGE,
  hasBusinessVerificationCapability,
} from "../config/businessVerificationCapabilities.js";
import {
  enforceFeatureForRequest,
  isEntitlementDeniedError,
} from "../services/subscriptionEntitlement.service.js";
import { uploadEmployeeAvatarImage } from "../services/upload.service.js";
import { removeUploadedObjectByPublicUrlIfPossible } from "../lib/supabaseStorageClient.js";
import {
  logServerError,
  clientSafeMessage,
  CLIENT_FALLBACK,
} from "../utils/httpErrors.js";

const VERIFICATION_REQUIRED_MSG = "QR code will be available after business verification.";

/** Accept only JSON booleans so the string "false" cannot enable a channel. */
function strictBoolean(value: unknown): boolean | undefined {
  if (value === true || value === false) return value;
  return undefined;
}

/** JSON body may send "" for cleared selects — treat as null for FK fields. */
function parseLocationIdFromBody(body: { locationId?: unknown }): string | null | undefined {
  if (body.locationId === undefined) return undefined;
  if (body.locationId === null) return null;
  const s = String(body.locationId).trim();
  return s === "" ? null : s;
}

/** True when the client is setting a numeric goal — not omitting or clearing (`null` / `""`). */
function isSettingNumericMonthlyGoal(monthlyGoal: unknown): boolean {
  return monthlyGoal !== undefined && monthlyGoal !== null && monthlyGoal !== "";
}

/** Employee editing their own monthly goal: only the value is validated (no employer-plan check). */
function validateOwnMonthlyGoal(res: Response, monthlyGoal: unknown): boolean {
  if (!isSettingNumericMonthlyGoal(monthlyGoal)) return true;
  const n = Number(monthlyGoal);
  if (Number.isNaN(n) || n < 0) {
    res.status(400).json({ message: "Monthly goal must be a non-negative number" });
    return false;
  }
  return true;
}

/**
 * Tip goals belong to the employee: they set them themselves (Tip goals page, profile settings).
 * The business only tracks progress, so a manager's staff edit may not set or clear a goal.
 */
const MANAGER_GOAL_EDIT_REFUSED = "Tip goals are set by employees themselves. Businesses can track progress but not set goals.";

export async function ensureMySlug(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const profile = await employeeService.ensureEmployeeSlugForUser(userId);
    return res.json(profile);
  } catch (err) {
    logServerError("employee.ensureMySlug", err);
    const msg = err instanceof Error ? err.message : "";
    if (msg === VERIFICATION_REQUIRED_MSG) {
      return res.status(403).json({ message: VERIFICATION_REQUIRED_MSG });
    }
    return res.status(400).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}

export async function getMyProfile(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const profile = await employeeService.getEmployeeProfileForUser(userId);
    if (!profile) {
      return res.status(404).json({ message: "Profile not found" });
    }
    return res.json(profile);
  } catch (err) {
    logServerError("employee.getMyProfile", err);
    return res.status(500).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}

export async function postMyReactivateReceiving(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const { reactivateEmployeeReceivingForUser } = await import(
      "../services/employeeStripeInactivity.service.js"
    );
    const { StripeConnectError } = await import("../services/stripeConnect.service.js");
    try {
      const result = await reactivateEmployeeReceivingForUser(userId);
      const profile = await employeeService.getEmployeeProfileForUser(userId);
      return res.json({ ...profile, receivingPaused: result.receivingPaused });
    } catch (err) {
      if (err instanceof StripeConnectError) {
        return res.status(err.httpStatus).json({ message: err.message, code: err.code });
      }
      throw err;
    }
  } catch (err) {
    logServerError("employee.postMyReactivateReceiving", err);
    return res.status(400).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}

export async function patchMyProfile(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const { name, bio, monthlyGoal, emailNotifications, pushNotifications, phone } = req.body;
    const tipInAppNotifications = strictBoolean(req.body.tipInAppNotifications);
    const tipPushNotifications = strictBoolean(req.body.tipPushNotifications);
    const tipEmailNotifications = strictBoolean(req.body.tipEmailNotifications);
    if (!validateOwnMonthlyGoal(res, monthlyGoal)) {
      return;
    }
    const updated = await employeeService.updateEmployeeSelf(userId, {
      ...(name !== undefined ? { name: String(name) } : {}),
      ...(bio !== undefined ? { bio: bio === null ? null : String(bio) } : {}),
      ...(monthlyGoal !== undefined
        ? { monthlyGoal: monthlyGoal === null ? null : Number(monthlyGoal) }
        : {}),
      ...(phone !== undefined ? { phone: String(phone).trim() || null } : {}),
      ...(emailNotifications !== undefined ? { emailNotifications: Boolean(emailNotifications) } : {}),
      ...(pushNotifications !== undefined ? { pushNotifications: Boolean(pushNotifications) } : {}),
      ...(tipInAppNotifications !== undefined ? { tipInAppNotifications } : {}),
      ...(tipPushNotifications !== undefined ? { tipPushNotifications } : {}),
      ...(tipEmailNotifications !== undefined ? { tipEmailNotifications } : {}),
    });
    const pushPrefTouched = pushNotifications !== undefined || tipPushNotifications !== undefined;
    if (pushPrefTouched && !updated.pushNotifications && !updated.tipPushNotifications) {
      const { removeAllPushDeviceTokensForUser } = await import(
        "../services/push/pushNotification.service.js"
      );
      await removeAllPushDeviceTokensForUser(userId);
    }
    return res.json(updated);
  } catch (err) {
    logServerError("employee.patchMyProfile", err);
    return res.status(400).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}

export async function uploadMyAvatar(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const file = req.file;
    if (!file?.buffer) {
      return res.status(400).json({ message: "Image file is required (field name: avatar)" });
    }
    const url = await uploadEmployeeAvatarImage(file.buffer, file.mimetype);
    try {
      const result = await employeeService.setEmployeeAvatarUrl(userId, url);
      return res.json(result);
    } catch (dbErr) {
      await removeUploadedObjectByPublicUrlIfPossible(url);
      throw dbErr;
    }
  } catch (err) {
    logServerError("employee.uploadMyAvatar", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't upload your photo. Please try again."),
    });
  }
}

export async function exportMyData(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const data = await employeeService.exportEmployeeData(userId);
    const dateStr = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="caretip-my-data-${dateStr}.json"`);
    return res.send(JSON.stringify(data, null, 2));
  } catch (err) {
    logServerError("employee.exportMyData", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't export your data. Please try again."),
    });
  }
}

export async function deleteMyAccount(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const { requestAccountErasure } = await import("../services/erasureRequest.service.js");
    const result = await requestAccountErasure(userId);
    if (!result.ok) {
      return res.status(409).json({
        message: result.message,
        blockers: result.status.blockers,
        status: result.status,
      });
    }
    // 200 (not 204): clients may need confirmation that tips were retained.
    return res.status(200).json({
      message: result.message,
      status: result.status,
      removal: "membership_and_access",
      financialRecords: "retained",
    });
  } catch (err) {
    logServerError("employee.deleteMyAccount", err);
    return res.status(400).json({
      message: clientSafeMessage(err, "We couldn't delete your account. Please try again."),
    });
  }
}

export async function getEmployees(req: Request, res: Response) {
  try {
    const businessId = req.query.businessId ?? req.params.businessId;
    if (!businessId || typeof businessId !== "string") {
      return res.status(400).json({ message: "businessId is required" });
    }

    const uid = req.user?.userId ?? req.user?.id;
    let managerOwnsBusiness = false;
    if (uid && req.user?.role === Role.MANAGER) {
      const owned = await prisma.business.findUnique({
        where: { userId: uid },
        select: { id: true },
      });
      managerOwnsBusiness = owned?.id === businessId;
    }

    if (!managerOwnsBusiness) {
      const business = await prisma.business.findFirst({
        where: { id: businessId, ...PUBLIC_BUSINESS_WHERE },
        select: { kycVerificationStatus: true, onboardingVerificationStatus: true },
      });
      // SEC-04: suspended / closed resolve to null → same response as an unknown business.
      if (
        !business ||
        !hasBusinessVerificationCapability(
          kycStatusToLegacyMirror(business.kycVerificationStatus),
          "activateTipping",
          {
            onboardingVerificationStatus: business.onboardingVerificationStatus,
          },
        )
      ) {
        return res.status(403).json({
          message: GO_LIVE_REQUIRED_MESSAGE,
          code: GO_LIVE_REQUIRED_CODE,
        });
      }
    }

    const employees = await employeeService.getEmployeesByBusinessId(businessId, {
      includeTipCounts: managerOwnsBusiness,
    });
    return res.json(employees);
  } catch (err) {
    logServerError("employee.getEmployees", err);
    return res.status(404).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}

export async function getEmployeeById(req: Request, res: Response) {
  try {
    const { employeeId } = req.params;
    if (!employeeId?.trim()) {
      return res.status(400).json({ message: "Employee ID is required" });
    }
    const trimmed = employeeId.trim();
    const employee = await employeeService.getEmployeeById(trimmed);
    if (!employee) {
      console.warn("[employee.getEmployeeById] not resolved", { scannedRouteId: trimmed });
      return res.status(404).json({ message: "Staff member not found" });
    }
    return res.json(employee);
  } catch (err) {
    logServerError("employee.getEmployeeById", err);
    const msg = err instanceof Error ? err.message : "";
    if (msg === VERIFICATION_REQUIRED_MSG) {
      return res.status(403).json({ message: VERIFICATION_REQUIRED_MSG });
    }
    return res.status(500).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}

export async function updateEmployee(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const business = await businessService.getBusinessByUserId(userId);
    if (!business) {
      return res.status(403).json({ message: "Only business owners can update employees" });
    }
    const { employeeId } = req.params;
    if (!employeeId?.trim()) {
      return res.status(400).json({ message: "Employee ID is required" });
    }
    const { name, role, jobTitle, isActive, email, locationId, tableIds } = req.body;
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, "monthlyGoal")) {
      return res.status(400).json({ code: "EMPLOYEE_GOAL_SELF_SERVICE_ONLY", message: MANAGER_GOAL_EDIT_REFUSED });
    }
    if (isActive !== undefined && typeof isActive !== "boolean") {
      return res.status(400).json({ message: "isActive must be a boolean" });
    }
    if (tableIds !== undefined && !Array.isArray(tableIds)) {
      return res.status(400).json({ message: "tableIds must be an array" });
    }
    const tableIdList =
      tableIds === undefined
        ? []
        : (tableIds as unknown[]).map((x) => String(x).trim()).filter((id) => id.length > 0);
    const normalizedLocationId: string | null | undefined =
      locationId === undefined
        ? undefined
        : locationId === null
          ? null
          : String(locationId).trim() || null;
    // Employee-to-location/table assignment is Pro. Gate any real change (assign, move or
    // clear); resending the current assignment is a no-op and stays allowed on Basic.
    if (normalizedLocationId !== undefined || tableIds !== undefined) {
      const change = await employeeService.describeStaffAssignmentChange(business.id, employeeId.trim(), {
        locationId: normalizedLocationId,
        tableIds: tableIds === undefined ? undefined : tableIdList,
      });
      if (change.tablesChanged && !(await enforceFeatureForRequest(req, res, "tableQr"))) {
        return;
      }
      if (change.locationChanged && !(await enforceFeatureForRequest(req, res, "locationQr"))) {
        return;
      }
    }
    const updated = await employeeService.updateEmployeeForBusiness(business.id, employeeId.trim(), {
      actorUserId: userId,
      name,
      jobTitle: role ?? jobTitle,
      isActive,
      email,
      ...(normalizedLocationId !== undefined ? { locationId: normalizedLocationId } : {}),
      ...(tableIds !== undefined
        ? {
            tableIds: tableIdList,
          }
        : {}),
    });
    return res.json(updated);
  } catch (err) {
    // Plan denials (team limit, teamManagement) keep their structured 403 body for the upgrade prompt.
    if (isEntitlementDeniedError(err)) {
      return res.status(err.status).json(err.payload);
    }
    logServerError("employee.updateEmployee", err);
    const msg = err instanceof Error ? err.message : "";
    const status = msg === "Employee not found" ? 404 : 400;
    return res.status(status).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}

export async function patchEmployeeStatus(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const business = await businessService.getBusinessByUserId(userId);
    if (!business) {
      return res.status(403).json({ message: "Only business owners can update employees" });
    }
    const { employeeId } = req.params;
    if (!employeeId?.trim()) {
      return res.status(400).json({ message: "Employee ID is required" });
    }
    const isActive = (req.body as { isActive?: unknown })?.isActive;
    if (typeof isActive !== "boolean") {
      return res.status(400).json({ message: "isActive must be a boolean" });
    }

    const updated = await employeeService.updateEmployeeActiveStatusForBusiness(
      business.id,
      employeeId.trim(),
      isActive
    );
    return res.json(updated);
  } catch (err) {
    // Plan denials (team limit, teamManagement) keep their structured 403 body for the upgrade prompt.
    if (isEntitlementDeniedError(err)) {
      return res.status(err.status).json(err.payload);
    }
    logServerError("employee.patchEmployeeStatus", err);
    const msg = err instanceof Error ? err.message : "";
    const status = msg === "Employee not found" ? 404 : 400;
    return res.status(status).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}

export async function ensureMissingEmployeeSlugs(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const business = await businessService.getBusinessByUserId(userId);
    if (!business) {
      return res.status(403).json({ message: "Only business owners can update employees" });
    }
    const result = await employeeService.ensureMissingEmployeeSlugsForBusiness(business.id);
    return res.json(result);
  } catch (err) {
    logServerError("employee.ensureMissingEmployeeSlugs", err);
    const msg = err instanceof Error ? err.message : "";
    if (msg === VERIFICATION_REQUIRED_MSG) {
      return res.status(403).json({ message: VERIFICATION_REQUIRED_MSG });
    }
    return res.status(400).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}

export async function ensureEmployeeSlug(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const business = await businessService.getBusinessByUserId(userId);
    if (!business) {
      return res.status(403).json({ message: "Only business owners can update employees" });
    }
    const { employeeId } = req.params;
    if (!employeeId?.trim()) {
      return res.status(400).json({ message: "Employee ID is required" });
    }
    const updated = await employeeService.ensureEmployeeSlugForBusiness(
      business.id,
      employeeId.trim(),
    );
    return res.json(updated);
  } catch (err) {
    logServerError("employee.ensureEmployeeSlug", err);
    const msg = err instanceof Error ? err.message : "";
    if (msg === VERIFICATION_REQUIRED_MSG) {
      return res.status(403).json({ message: VERIFICATION_REQUIRED_MSG });
    }
    const status = msg === "Employee not found" ? 404 : 400;
    return res.status(status).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}

export async function regenerateEmployeeSlug(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const business = await businessService.getBusinessByUserId(userId);
    if (!business) {
      return res.status(403).json({ message: "Only business owners can update employees" });
    }
    const { employeeId } = req.params;
    if (!employeeId?.trim()) {
      return res.status(400).json({ message: "Employee ID is required" });
    }
    const updated = await employeeService.regenerateEmployeeSlugForBusiness(
      business.id,
      employeeId.trim()
    );
    return res.json(updated);
  } catch (err) {
    logServerError("employee.regenerateEmployeeSlug", err);
    const msg = err instanceof Error ? err.message : "";
    if (msg === VERIFICATION_REQUIRED_MSG) {
      return res.status(403).json({ message: VERIFICATION_REQUIRED_MSG });
    }
    const status = msg === "Employee not found" ? 404 : 400;
    return res.status(status).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}

export async function deleteEmployee(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const business = await businessService.getBusinessByUserId(userId);
    if (!business) {
      return res.status(403).json({ message: "Only business owners can remove employees" });
    }
    const { employeeId } = req.params;
    if (!employeeId?.trim()) {
      return res.status(400).json({ message: "Employee ID is required" });
    }
    await employeeService.deleteEmployeeForBusiness(business.id, employeeId.trim());
    // F-04 / T-F04-b: manager remove is membership soft-remove, not Art. 17 erasure.
    return res.status(200).json({
      removal: "membership",
      financialRecords: "retained",
    });
  } catch (err) {
    logServerError("employee.deleteEmployee", err);
    const msg = err instanceof Error ? err.message : "";
    const status = msg === "Employee not found" ? 404 : 500;
    return res.status(status).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}

export async function createEmployee(req: Request, res: Response) {
  try {
    const userId = req.user?.userId ?? req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const business = await businessService.getBusinessByUserId(userId);
    if (!business) {
      return res.status(403).json({ message: "Only business owners can add employees" });
    }
    const { name, role, email, phone } = req.body;
    if (req.body.tableIds !== undefined && !Array.isArray(req.body.tableIds)) {
      return res.status(400).json({ message: "tableIds must be an array" });
    }
    const tableIdList =
      req.body.tableIds === undefined
        ? []
        : (req.body.tableIds as unknown[])
            .map((x) => String(x).trim())
            .filter((id: string) => id.length > 0);
    if (tableIdList.length > 0) {
      if (!(await enforceFeatureForRequest(req, res, "tableQr"))) {
        return;
      }
    }
    // Assigning a new employee to a location is Pro (locationQr); "not set" stays allowed.
    if (parseLocationIdFromBody(req.body)) {
      if (!(await enforceFeatureForRequest(req, res, "locationQr"))) {
        return;
      }
    }
    const jobTitle = role ?? req.body.jobTitle;
    const explicitLocale =
      typeof req.body.locale === "string" && req.body.locale.trim()
        ? String(req.body.locale).trim()
        : undefined;
    const acceptLanguage = req.get("accept-language") ?? undefined;
    const employee = await employeeService.createEmployeeWithActivation({
      name: name ?? "",
      jobTitle: jobTitle ?? "Staff",
      email: email ?? "",
      phone: phone ? String(phone).trim() : undefined,
      businessId: business.id,
      locationId: parseLocationIdFromBody(req.body),
      tableIds:
        req.body.tableIds === undefined
          ? undefined
          : tableIdList,
      explicitLocale,
      acceptLanguage,
    });
    const { activationToken: _token, ...safe } = employee;
    return res.status(201).json(safe);
  } catch (err) {
    // Plan denials (team limit, teamManagement) keep their structured 403 body for the upgrade prompt.
    if (isEntitlementDeniedError(err)) {
      return res.status(err.status).json(err.payload);
    }
    logServerError("employee.createEmployee", err);
    return res.status(400).json({
      message: clientSafeMessage(err, CLIENT_FALLBACK.employee),
    });
  }
}
