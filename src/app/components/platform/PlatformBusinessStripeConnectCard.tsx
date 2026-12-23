import { useState } from "react";
import { useTranslation } from "react-i18next";
import { BellRing, Landmark, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { remindPlatformBusinessToConnectStripe, type PlatformBusinessRow } from "../../lib/api";
import { isApiRequestError } from "../../lib/apiError";
import { logClientError } from "../../lib/clientLog";
import { ConsoleCard, ConsoleDl, ConsoleStatus, type ConsoleTone } from "./console/AdminConsole";
import { formatDateShort } from "./console/consoleFormat";

const STATE_TONE: Record<string, ConsoleTone> = {
  connected: "success",
  setup_required: "attention",
  action_required: "attention",
  restricted: "failure",
  not_connected: "neutral",
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Venue's own Stripe Connect status + "Remind to connect Stripe" (inbox + push to the manager).
 * The server sends at most one reminder per venue per 24 h and also reminds automatically every 3 days.
 */
export function PlatformBusinessStripeConnectCard({
  row,
  onReminded,
}: {
  row: PlatformBusinessRow;
  onReminded: (sentAtIso: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [sending, setSending] = useState(false);
  const connect = row.businessStripeConnect;
  if (!connect) return null;

  const approved = row.verificationStatus === "verified";
  const active = (row.operationalStatus ?? "active") === "active" && row.ownerIsActive !== false;
  const sentAt = connect.reminderSentAt ? new Date(connect.reminderSentAt) : null;
  const recentlyReminded = sentAt != null && Date.now() - sentAt.getTime() < DAY_MS;
  const canRemind = !connect.ready && approved && active && !recentlyReminded;

  const hint = connect.ready
    ? t("admin.businessDetailPage.stripeReminder.hintReady")
    : !approved || !active
      ? t("admin.businessDetailPage.stripeReminder.hintNotEligible")
      : recentlyReminded
        ? t("admin.businessDetailPage.stripeReminder.hintRecent")
        : t("admin.businessDetailPage.stripeReminder.hintAuto");

  const send = async () => {
    if (!canRemind || sending) return;
    setSending(true);
    try {
      await remindPlatformBusinessToConnectStripe(row.id);
      toast.success(t("admin.businessDetailPage.stripeReminder.sent", { name: row.name }));
      onReminded(new Date().toISOString());
    } catch (err) {
      if (isApiRequestError(err) && err.code === "RECENTLY_REMINDED") {
        toast.message(t("admin.businessDetailPage.stripeReminder.recent"));
      } else if (isApiRequestError(err) && err.code === "ALREADY_READY") {
        toast.message(t("admin.businessDetailPage.stripeReminder.alreadyReady"));
      } else if (isApiRequestError(err) && err.code === "NOT_ELIGIBLE") {
        toast.message(t("admin.businessDetailPage.stripeReminder.hintNotEligible"));
      } else {
        logClientError("PlatformBusinessStripeConnectCard.send", err);
        toast.error(t("admin.businessDetailPage.stripeReminder.failed"));
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <ConsoleCard
      icon={Landmark}
      title={t("admin.businessDetailPage.stripeReminder.title")}
      description={hint}
      actions={
        connect.ready ? null : (
          <button
            type="button"
            className="ac-btn ac-btn--primary ac-btn--sm"
            disabled={!canRemind || sending}
            aria-busy={sending}
            onClick={() => void send()}
          >
            {sending ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <BellRing className="h-4 w-4" aria-hidden />
            )}
            {t("admin.businessDetailPage.stripeReminder.button")}
          </button>
        )
      }
    >
      <ConsoleDl
        items={[
          {
            key: "status",
            label: t("admin.businessDetailPage.stripeReminder.status"),
            value: (
              <ConsoleStatus tone={STATE_TONE[connect.connectionState] ?? "neutral"}>
                {t(`admin.businessDetailPage.payoutState.${connect.connectionState}`)}
              </ConsoleStatus>
            ),
          },
          {
            key: "last",
            label: t("admin.businessDetailPage.stripeReminder.lastReminder"),
            value: connect.reminderSentAt
              ? formatDateShort(connect.reminderSentAt, i18n.language)
              : t("admin.businessDetailPage.stripeReminder.never"),
          },
        ]}
      />
    </ConsoleCard>
  );
}
