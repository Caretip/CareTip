import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { BellRing, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import {
  getEmployeeTipPayoutMode,
  remindTeamToConnectStripe,
  type EmployeeTipPayoutMode,
} from "../../../lib/api";
import { isApiRequestError } from "../../../lib/apiError";
import { logClientError } from "../../../lib/clientLog";

/**
 * Team page: remind staff whose Stripe is not ready (inbox + push; the server sends at most one
 * reminder per person per 24 h). Only offered in direct-to-employee mode, where staff need Stripe.
 */
export function TeamStripeReminderButton({ notReadyCount }: { notReadyCount: number }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<EmployeeTipPayoutMode | null>(null);
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void getEmployeeTipPayoutMode()
      .then((res) => {
        if (!cancelled) setMode(res.mode);
      })
      .catch((err) => {
        logClientError("TeamStripeReminderButton.mode", err);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (mode !== "direct_to_employee" || notReadyCount <= 0) return null;

  const send = async () => {
    setSending(true);
    try {
      const res = await remindTeamToConnectStripe();
      if (res.reminded > 0) toast.success(t("business.teamReminder.remindSent", { count: res.reminded }));
      else if (res.eligible === 0) toast.message(t("business.teamReminder.remindNoneNeeded"));
      else toast.message(t("business.teamReminder.remindAllRecent"));
      setOpen(false);
    } catch (err) {
      if (isApiRequestError(err) && err.status === 409) {
        toast.message(t("business.teamReminder.remindNotNeeded"));
        setOpen(false);
      } else {
        logClientError("TeamStripeReminderButton.send", err);
        toast.error(t("business.teamReminder.remindFailed"));
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="mt-2">
      <Button type="button" variant="outline" size="sm" className="h-9 gap-1.5" onClick={() => setOpen(true)}>
        <BellRing className="h-4 w-4" aria-hidden />
        {t("business.teamReminder.remindButton")}
      </Button>
      <Dialog open={open} onOpenChange={(next) => (!sending ? setOpen(next) : undefined)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("business.teamReminder.remindConfirmTitle")}</DialogTitle>
            <DialogDescription>{t("business.teamReminder.remindConfirmBody")}</DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={sending}>
              {t("business.teamReminder.remindCancel")}
            </Button>
            <Button type="button" onClick={() => void send()} disabled={sending} aria-busy={sending || undefined}>
              {sending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              {t("business.teamReminder.remindConfirmAction")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
