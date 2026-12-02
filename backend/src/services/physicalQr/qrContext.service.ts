import { prisma } from "../../prisma.js";
import {
  PHYSICAL_QR_SAMPLE_URL_FORBIDDEN,
  type PhysicalQrContextType,
} from "../../lib/physicalQr/types.js";
import {
  canonicalEmployeeLegacyUrl,
  canonicalEmployeeUrl,
  canonicalLocationUrl,
  canonicalStorefrontUrl,
  canonicalTableUrl,
} from "../../lib/physicalQr/publicUrl.js";
import { isPhysicalQrFreeOrderAvailable } from "./physicalQrPricing.service.js";
import {
  featureAccessDeniedPayload,
  hasFeatureForEntitlements,
  resolveSubscriptionEntitlements,
  type SubscriptionEntitlementState,
} from "../subscriptionEntitlement.service.js";

/** Location / table (area) QR products are Pro; storefront + employee QR stay on Basic. */
const CONTEXT_CAPABILITY = {
  location: "locationQr",
  table: "tableQr",
} as const;

/**
 * Checkout / payment recheck: the first plan denial for an order's QR context types, or null.
 * An order created before location/table QR became Pro (or before a downgrade) must not be
 * paid or fulfilled unless the business is entitled *now*. Storefront + employee are never gated.
 */
export async function findPhysicalQrOrderPlanDenial(
  businessId: string,
  contextTypes: ReadonlyArray<string | null | undefined>,
  entitlements?: SubscriptionEntitlementState,
): Promise<{ code: string; message: string; capability: string } | null> {
  const needed = [
    ...new Set(
      contextTypes
        .map((t) => String(t ?? "").trim())
        .filter((t): t is keyof typeof CONTEXT_CAPABILITY => t in CONTEXT_CAPABILITY)
        .map((t) => CONTEXT_CAPABILITY[t]),
    ),
  ];
  if (needed.length === 0) return null;
  const state = entitlements ?? (await resolveSubscriptionEntitlements(businessId));
  for (const capability of needed) {
    if (!hasFeatureForEntitlements(state, capability)) {
      const denied = featureAccessDeniedPayload(state, capability);
      return { code: denied.code, message: denied.message, capability };
    }
  }
  return null;
}

async function assertContextCapability(
  businessId: string,
  type: keyof typeof CONTEXT_CAPABILITY,
  entitlements: SubscriptionEntitlementState | undefined,
): Promise<void> {
  const state = entitlements ?? (await resolveSubscriptionEntitlements(businessId));
  const capability = CONTEXT_CAPABILITY[type];
  if (hasFeatureForEntitlements(state, capability)) return;
  const denied = featureAccessDeniedPayload(state, capability);
  throw new PhysicalQrContextError(denied.code, denied.message, 403);
}

export class PhysicalQrContextError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export type ResolvedPhysicalQrContext = {
  qrContextType: PhysicalQrContextType;
  qrSubjectId: string | null;
  qrTargetUrl: string;
  label: string;
  locationId: string | null;
  locationName: string | null;
};

function assertNotSampleUrl(url: string): void {
  if (url.trim() === PHYSICAL_QR_SAMPLE_URL_FORBIDDEN) {
    throw new PhysicalQrContextError(
      "FORBIDDEN_SAMPLE_URL",
      "Physical orders cannot encode the QR Studio sample URL.",
      400,
    );
  }
}

export async function listBusinessLocationsForPrint(businessId: string): Promise<
  Array<{ id: string; name: string }>
> {
  return prisma.location.findMany({
    where: { businessId },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
}

/** Stable primary venue: first location by name. Null when the business has no venue rows. */
export function derivePrimaryLocationId(locations: Array<{ id: string }>): string | null {
  return locations[0]?.id ?? null;
}

export async function resolvePhysicalQrContext(input: {
  businessId: string;
  qrContextType: unknown;
  qrSubjectId?: unknown;
  locations?: Array<{ id: string; name: string }>;
  /** Pre-resolved entitlements (avoids one lookup per cart line). Resolved lazily when omitted. */
  entitlements?: SubscriptionEntitlementState;
}): Promise<ResolvedPhysicalQrContext> {
  const type = String(input.qrContextType ?? "").trim() as PhysicalQrContextType;
  const subjectId =
    typeof input.qrSubjectId === "string" && input.qrSubjectId.trim()
      ? input.qrSubjectId.trim()
      : null;

  const business = await prisma.business.findUnique({
    where: { id: input.businessId },
    select: { id: true, slug: true, name: true, brandDisplayName: true },
  });
  if (!business) {
    throw new PhysicalQrContextError("BUSINESS_NOT_FOUND", "Business not found", 404);
  }

  const brand = business.brandDisplayName?.trim() || business.name;
  const locations = input.locations ?? (await listBusinessLocationsForPrint(input.businessId));
  const primaryId = derivePrimaryLocationId(locations);
  const primaryName = locations.find((l) => l.id === primaryId)?.name ?? brand;

  if (type === "storefront") {
    const url = canonicalStorefrontUrl(business.slug);
    assertNotSampleUrl(url);
    return {
      qrContextType: "storefront",
      qrSubjectId: null,
      qrTargetUrl: url,
      label: brand,
      locationId: primaryId,
      locationName: primaryName,
    };
  }

  if (type === "employee") {
    if (!subjectId) {
      throw new PhysicalQrContextError("QR_SUBJECT_REQUIRED", "Employee id is required");
    }
    const employee = await prisma.employee.findFirst({
      where: { id: subjectId, isDeleted: false },
      select: { id: true, name: true, slug: true, businessId: true, locationId: true, location: { select: { name: true } } },
    });
    if (!employee || employee.businessId !== input.businessId) {
      throw new PhysicalQrContextError(
        "CROSS_TENANT_QR",
        "That QR does not belong to this business.",
        403,
      );
    }
    const url =
      employee.slug && business.slug
        ? canonicalEmployeeUrl(business.slug, employee.slug)
        : canonicalEmployeeLegacyUrl(employee.id);
    assertNotSampleUrl(url);
    const locationId = employee.locationId || primaryId;
    return {
      qrContextType: "employee",
      qrSubjectId: employee.id,
      qrTargetUrl: url,
      label: employee.name,
      locationId,
      locationName: employee.location?.name ?? primaryName,
    };
  }

  if (type === "location") {
    if (!subjectId) {
      throw new PhysicalQrContextError("QR_SUBJECT_REQUIRED", "Location id is required");
    }
    const location = await prisma.location.findUnique({
      where: { id: subjectId },
      select: { id: true, name: true, businessId: true },
    });
    if (!location || location.businessId !== input.businessId) {
      throw new PhysicalQrContextError(
        "CROSS_TENANT_QR",
        "That QR does not belong to this business.",
        403,
      );
    }
    // Ownership first (cross-tenant ids keep CROSS_TENANT_QR), then the Pro plan gate.
    await assertContextCapability(input.businessId, "location", input.entitlements);
    const url = canonicalLocationUrl(location.id);
    assertNotSampleUrl(url);
    return {
      qrContextType: "location",
      qrSubjectId: location.id,
      qrTargetUrl: url,
      label: location.name,
      locationId: location.id,
      locationName: location.name,
    };
  }

  if (type === "table") {
    if (!subjectId) {
      throw new PhysicalQrContextError("QR_SUBJECT_REQUIRED", "Table id is required");
    }
    const table = await prisma.table.findUnique({
      where: { id: subjectId },
      select: {
        id: true,
        name: true,
        locationId: true,
        location: { select: { businessId: true, name: true } },
      },
    });
    if (!table || table.location.businessId !== input.businessId) {
      throw new PhysicalQrContextError(
        "CROSS_TENANT_QR",
        "That QR does not belong to this business.",
        403,
      );
    }
    // Ownership first (cross-tenant ids keep CROSS_TENANT_QR), then the Pro plan gate.
    await assertContextCapability(input.businessId, "table", input.entitlements);
    const url = canonicalTableUrl(table.id);
    assertNotSampleUrl(url);
    return {
      qrContextType: "table",
      qrSubjectId: table.id,
      qrTargetUrl: url,
      label: `${table.name} · ${table.location.name}`,
      locationId: table.locationId,
      locationName: table.location.name,
    };
  }

  throw new PhysicalQrContextError("INVALID_QR_CONTEXT", "Unsupported QR type");
}

export async function listPhysicalQrContextOptions(businessId: string) {
  const [business, employees, locations, tables, freeOrderAvailable, entitlements] = await Promise.all([
    prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, name: true, brandDisplayName: true, slug: true },
    }),
    prisma.employee.findMany({
      where: { businessId, isDeleted: false, isActive: true },
      select: { id: true, name: true, slug: true, locationId: true },
      orderBy: { name: "asc" },
    }),
    listBusinessLocationsForPrint(businessId),
    prisma.table.findMany({
      where: { location: { businessId } },
      select: { id: true, name: true, locationId: true, location: { select: { name: true } } },
      orderBy: { name: "asc" },
    }),
    isPhysicalQrFreeOrderAvailable(businessId),
    resolveSubscriptionEntitlements(businessId),
  ]);
  if (!business) {
    throw new PhysicalQrContextError("BUSINESS_NOT_FOUND", "Business not found", 404);
  }
  const primaryLocationId = derivePrimaryLocationId(locations);
  // Basic: hide location / area QR products (legacy rows stay in the DB, not offered for print).
  const locationQrEnabled = hasFeatureForEntitlements(entitlements, "locationQr");
  const tableQrEnabled = hasFeatureForEntitlements(entitlements, "tableQr");
  return {
    storefront: {
      id: business.id,
      label: business.brandDisplayName?.trim() || business.name,
      locationId: primaryLocationId,
    },
    employees: employees.map((e) => ({
      id: e.id,
      label: e.name,
      locationId: e.locationId || primaryLocationId,
    })),
    locations: (locationQrEnabled ? locations : []).map((l) => ({
      id: l.id,
      label: l.name,
      locationId: l.id,
      isPrimary: l.id === primaryLocationId,
    })),
    tables: (tableQrEnabled ? tables : []).map((t) => ({
      id: t.id,
      label: `${t.name} · ${t.location.name}`,
      locationId: t.locationId,
    })),
    locationQrEnabled,
    tableQrEnabled,
    primaryLocationId,
    freeOrderAvailable,
  };
}
