import { useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { patchBusinessProfile } from "../../../lib/api";
import { logClientError } from "../../../lib/clientLog";
import { toUserFriendlyMessage } from "../../../lib/errorMessages";
import { Button } from "@/components/ui/button";
import { Input } from "@/app/components/ui/input";
import { BusinessSettingsPanelShell } from "./BusinessSettingsPanelShell";
import type { useBusinessSettingsData } from "./useBusinessSettingsData";

type Props = Pick<
  ReturnType<typeof useBusinessSettingsData>,
  "user" | "loading" | "contactPhone" | "setContactPhone" | "initialPhone" | "setInitialPhone"
>;

/** General — the manager's own account: name and sign-in email (read-only), contact phone (editable). */
export function BusinessSettingsGeneralPanel({
  user,
  loading,
  contactPhone,
  setContactPhone,
  initialPhone,
  setInitialPhone,
}: Props) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);

  const managerName = user?.name?.trim() || "—";
  const email = user?.email?.trim() || "—";
  const phoneDirty = contactPhone.trim() !== initialPhone.trim();

  const handleSave = async () => {
    if (!user || user.role !== "business") return;
    setSaving(true);
    try {
      const updated = await patchBusinessProfile({
        contactPhone: contactPhone.trim() || null,
      });
      // Show what the server stored (it normalises, e.g. strips spaces), not what was typed.
      const stored = updated?.contactPhone ?? (contactPhone.trim() || "");
      setContactPhone(stored);
      setInitialPhone(stored);
      setEditing(false);
      toast.success(t("business.accountSettings.toastProfileSaved"));
    } catch (e) {
      logClientError("BusinessSettingsGeneralPanel.save", e);
      toast.error(toUserFriendlyMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = () => {
    setContactPhone(initialPhone);
    setEditing(false);
  };

  return (
    <BusinessSettingsPanelShell embedded>
      {loading ? (
        <p className="text-sm text-muted-foreground">{t("business.settings.loading")}</p>
      ) : (
        <div className="ct-bs-stack">
          <div className="ct-es-rows">
            <div className="ct-es-row">
              <div className="ct-es-row__text">
                <p className="ct-es-row__desc">{t("business.settings.panels.managerName")}</p>
                <p className="ct-bs-value">{managerName}</p>
              </div>
            </div>
            <div className="ct-es-row">
              <div className="ct-es-row__text">
                <p className="ct-es-row__desc">{t("business.accountSettings.labelEmail")}</p>
                <p className="ct-bs-value">{email}</p>
              </div>
              <span className="ct-bs-pill">{t("business.settings.readOnly")}</span>
            </div>
            <div className={editing ? "ct-es-row ct-es-row--stack" : "ct-es-row"}>
              {editing ? (
                <form
                  className="ct-bs-inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSave();
                  }}
                >
                  <label htmlFor="business-contact-phone" className="ct-es-row__desc">
                    {t("business.accountSettings.labelContactPhone")}
                  </label>
                  <Input
                    id="business-contact-phone"
                    type="tel"
                    inputMode="tel"
                    autoComplete="tel"
                    value={contactPhone}
                    autoFocus
                    onChange={(e) => setContactPhone(e.target.value)}
                    placeholder={t("business.accountSettings.phPhone")}
                  />
                  <div className="ct-es-footer__actions">
                    <Button type="button" variant="ghost" className="ct-es-btn" onClick={handleCancel} disabled={saving}>
                      {t("business.accountSettings.cancel")}
                    </Button>
                    <Button type="submit" className="ct-es-btn" disabled={saving || !phoneDirty}>
                      {saving ? t("common.savingChanges") : t("business.accountSettings.saveProfile")}
                    </Button>
                  </div>
                </form>
              ) : (
                <>
                  <div className="ct-es-row__text">
                    <p className="ct-es-row__desc">{t("business.accountSettings.labelContactPhone")}</p>
                    <p className={initialPhone.trim() ? "ct-bs-value" : "ct-bs-value ct-bs-value--empty"}>
                      {initialPhone.trim() || t("business.settings.notSet")}
                    </p>
                  </div>
                  <Button type="button" variant="outline" className="ct-es-btn" onClick={() => setEditing(true)}>
                    {t("business.accountSettings.editShort")}
                  </Button>
                </>
              )}
            </div>
          </div>

          <p className="ct-bs-note">
            {t("business.settings.generalHintLead")}{" "}
            <Link to="/dashboard/settings?section=business" replace className="ct-es-link">
              {t("business.settings.sections.business")}
            </Link>
          </p>
        </div>
      )}
    </BusinessSettingsPanelShell>
  );
}
