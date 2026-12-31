import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { patchMyAccountSettings } from "../../../lib/api";
import { logClientError } from "../../../lib/clientLog";
import { registerFcmDeviceToken, unregisterFcmDeviceToken } from "../../../lib/fcmPush";
import { toUserFriendlyMessage } from "../../../lib/errorMessages";
import { BusinessSettingsPanelShell } from "./BusinessSettingsPanelShell";
import { Switch } from "@/app/components/ui/switch";
import { Label } from "@/app/components/ui/label";
import type { useBusinessSettingsData } from "./useBusinessSettingsData";

type Props = Pick<
  ReturnType<typeof useBusinessSettingsData>,
  | "loading"
  | "tipReceivedNotifications"
  | "setTipReceivedNotifications"
  | "setSummaryEmails"
  | "systemAlerts"
  | "setSystemAlerts"
  | "notifyNewLogin"
  | "setNotifyNewLogin"
>;

export function BusinessSettingsNotificationsPanel({
  loading,
  tipReceivedNotifications,
  setTipReceivedNotifications,
  setSummaryEmails,
  systemAlerts,
  setSystemAlerts,
  notifyNewLogin,
  setNotifyNewLogin,
}: Props) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);

  /** Optimistic: flip now, confirm on success, put the switch back if the save fails. */
  const savePrefs = async (patch: Parameters<typeof patchMyAccountSettings>[0], revert: () => void) => {
    setSaving(true);
    try {
      const updated = await patchMyAccountSettings(patch);
      setTipReceivedNotifications(updated.tipReceivedNotifications);
      setSummaryEmails(updated.summaryEmails);
      setSystemAlerts(updated.systemAlerts);
      setNotifyNewLogin(updated.notifyNewLogin);
      toast.success(t("business.accountSettings.toastPrefsSaved"));
      const wantsPush =
        updated.tipReceivedNotifications ||
        updated.systemAlerts ||
        updated.notifyNewLogin;
      if (wantsPush) {
        await registerFcmDeviceToken({ requestPermission: true, dedupe: false });
      } else {
        await unregisterFcmDeviceToken();
      }
    } catch (e) {
      revert();
      logClientError("BusinessSettingsNotificationsPanel.save", e);
      toast.error(toUserFriendlyMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const rows = [
    {
      id: "biz-notif-tips",
      title: t("business.accountSettings.tipNotifTitle"),
      desc: t("business.accountSettings.tipNotifDesc"),
      aria: t("business.accountSettings.ariaTipNotif"),
      checked: tipReceivedNotifications,
      onChange: (next: boolean) => {
        setTipReceivedNotifications(next);
        void savePrefs({ tipReceivedNotifications: next }, () => setTipReceivedNotifications(!next));
      },
    },
    {
      id: "biz-notif-system",
      title: t("business.accountSettings.systemTitle"),
      desc: t("business.accountSettings.systemDesc"),
      aria: t("business.accountSettings.ariaSystem"),
      checked: systemAlerts,
      onChange: (next: boolean) => {
        setSystemAlerts(next);
        void savePrefs({ systemAlerts: next }, () => setSystemAlerts(!next));
      },
    },
    {
      id: "biz-notif-login",
      title: t("business.accountSettings.loginTitle"),
      desc: t("business.accountSettings.loginDesc"),
      aria: t("business.accountSettings.ariaLogin"),
      checked: notifyNewLogin,
      onChange: (next: boolean) => {
        setNotifyNewLogin(next);
        void savePrefs({ notifyNewLogin: next }, () => setNotifyNewLogin(!next));
      },
    },
  ];

  return (
    <BusinessSettingsPanelShell embedded>
      {loading ? (
        <p className="text-sm text-muted-foreground">{t("business.settings.loading")}</p>
      ) : (
        <div className="ct-bs-stack" aria-busy={saving || undefined}>
          <div className="ct-es-rows">
            {rows.map((row) => (
              <div key={row.id} className="ct-es-row">
                <div className="ct-es-row__text">
                  <Label htmlFor={row.id} className="ct-es-row__title">
                    {row.title}
                  </Label>
                  <p className="ct-es-row__desc">{row.desc}</p>
                </div>
                <Switch
                  id={row.id}
                  checked={row.checked}
                  disabled={saving}
                  aria-label={row.aria}
                  onCheckedChange={row.onChange}
                />
              </div>
            ))}
          </div>
          <p className="ct-bs-note">{t("business.settings.notificationsNote")}</p>
        </div>
      )}
    </BusinessSettingsPanelShell>
  );
}
