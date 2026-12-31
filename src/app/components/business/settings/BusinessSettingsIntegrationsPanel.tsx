import { Plug } from "lucide-react";
import { useTranslation } from "react-i18next";
import { BusinessSettingsPanelShell } from "./BusinessSettingsPanelShell";

/** Integrations — not available yet; a compact, honest placeholder (no tall empty canvas). */
export function BusinessSettingsIntegrationsPanel() {
  const { t } = useTranslation();
  return (
    <BusinessSettingsPanelShell embedded>
      <div className="ct-bs-soon">
        <span className="ct-bs-soon__icon" aria-hidden>
          <Plug className="h-5 w-5" />
        </span>
        <div className="min-w-0">
          <p className="ct-bs-soon__title">
            {t("business.settings.panels.integrationsTitle")}
            <span className="ct-bs-pill ct-bs-pill--brand">{t("common.comingSoonBadge")}</span>
          </p>
          <p className="ct-es-row__desc">{t("business.settings.integrations.comingSoon")}</p>
        </div>
      </div>
    </BusinessSettingsPanelShell>
  );
}
