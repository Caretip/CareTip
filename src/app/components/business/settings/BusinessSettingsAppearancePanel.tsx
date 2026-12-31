import { useTranslation } from "react-i18next";
import { changeAppLanguage, type AppLanguage } from "@/i18n/i18n";
import { BusinessSettingsPanelShell } from "./BusinessSettingsPanelShell";
import { ThemeAppearanceControl } from "@/app/components/theme/ThemeAppearanceControl";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/app/components/ui/select";

/** Preferences — theme + language in one Settings destination. */
export function BusinessSettingsAppearancePanel() {
  const { t, i18n } = useTranslation();
  const current: AppLanguage = i18n.language?.startsWith("de") ? "de" : "en";

  return (
    <BusinessSettingsPanelShell embedded>
      <div className="ct-bs-stack">
        <div className="ct-es-theme">
          <ThemeAppearanceControl variant="inline" />
        </div>

        <div className="ct-es-rows">
          <div className="ct-es-row">
            <div className="ct-es-row__text">
              <Label htmlFor="settings-language" className="ct-es-row__title">
                {t("business.settings.panels.languageTitle")}
              </Label>
              <p className="ct-es-row__desc">{t("business.settings.panels.languageDesc")}</p>
            </div>
            <Select
              value={current}
              onValueChange={(lng) => {
                void changeAppLanguage(lng as AppLanguage);
              }}
            >
              <SelectTrigger id="settings-language" className="ct-es-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="en">{t("business.settings.language.en")}</SelectItem>
                <SelectItem value="de">{t("business.settings.language.de")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>
    </BusinessSettingsPanelShell>
  );
}
