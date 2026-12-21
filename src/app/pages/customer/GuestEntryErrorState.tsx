import { Link } from "react-router";
import { QrCode, WifiOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { isApiRequestError } from "../../lib/apiError";
import { isApiConnectivityError } from "../../lib/errorMessages";
import { customerFlowUi as cf } from "./customerFlowUi";

/** What the scanned code was meant to open — only used for the "not found" wording. */
export type GuestEntrySubject = "teamMember" | "venue" | "table" | "location";

export type GuestEntryErrorKind = "notFound" | "inactive" | "connection" | "unavailable";

export type GuestEntryError = { kind: GuestEntryErrorKind; subject: GuestEntrySubject };

/**
 * Turns a failed QR lookup into guest-facing wording. Server messages are written for merchants
 * (an unknown or locked table answered "Your business verification is still in progress…", in English)
 * and are never shown to guests. A 403 is the API's single answer for locked or unknown codes
 * (enumeration resistance), so it reads as "not active".
 */
export function classifyGuestEntryError(err: unknown, subject: GuestEntrySubject): GuestEntryError {
  if (isApiRequestError(err)) {
    if (err.status === 404 || err.status === 410) return { kind: "notFound", subject };
    if (err.status === 403) return { kind: "inactive", subject };
    return { kind: "unavailable", subject };
  }
  if (isApiConnectivityError(err)) return { kind: "connection", subject };
  return { kind: "unavailable", subject };
}

function copyFor(error: GuestEntryError, t: TFunction): { title: string; body: string } {
  switch (error.kind) {
    case "notFound":
      return {
        title: t(`tipFlow.entryError.notFoundTitle.${error.subject}`),
        body: t("tipFlow.entryError.notFoundBody"),
      };
    case "inactive":
      return { title: t("tipFlow.entryError.inactiveTitle"), body: t("tipFlow.entryError.inactiveBody") };
    case "connection":
      return { title: t("tipFlow.entryError.connectionTitle"), body: t("tipFlow.entryError.connectionBody") };
    default:
      return { title: t("tipFlow.entryError.unavailableTitle"), body: t("tipFlow.entryError.unavailableBody") };
  }
}

/** Guest wording only (for pages that already lay out their own error state). */
export function guestEntryErrorBody(error: GuestEntryError, t: TFunction): string {
  return copyFor(error, t).body;
}

/**
 * Full-page state for a QR entry that could not open: what happened, what to do, and Try again where
 * retrying can help (connection, temporary errors). A plain string keeps older call sites working.
 */
export function GuestEntryErrorState({ error }: { error: GuestEntryError | string }) {
  const { t } = useTranslation();
  const resolved = typeof error === "string" ? null : error;
  const { title, body } = resolved ? copyFor(resolved, t) : { title: t("tipFlow.entryError.unavailableTitle"), body: error as string };
  const retryable = resolved != null && (resolved.kind === "connection" || resolved.kind === "unavailable");

  return (
    <div className={cf.stateCenter} data-caretip-route-ready="" role="alert" aria-live="assertive">
      <div className="flex max-w-sm flex-col items-center text-center">
        <span
          className="mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-primary/10 text-foreground/80 ring-1 ring-primary/20"
          aria-hidden
        >
          {resolved?.kind === "connection" ? (
            <WifiOff className="h-6 w-6" strokeWidth={2} />
          ) : (
            <QrCode className="h-6 w-6" strokeWidth={2} />
          )}
        </span>
        <h1 className="text-xl font-semibold tracking-tight text-foreground">{title}</h1>
        <p className="mt-2 text-[0.95rem] leading-relaxed text-muted-foreground">{body}</p>
        {retryable ? (
          <button
            type="button"
            onClick={() => window.location.reload()}
            className={`${cf.btnPrimaryLg} mt-6 w-full max-w-xs`}
          >
            {t("tipFlow.entryError.retry")}
          </button>
        ) : null}
        <Link
          to="/"
          className="mt-4 text-sm font-semibold text-primary underline-offset-2 hover:underline"
        >
          {t("tipFlow.common.goHomeLink")}
        </Link>
      </div>
    </div>
  );
}
