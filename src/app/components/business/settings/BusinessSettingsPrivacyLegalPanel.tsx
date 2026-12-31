import { Download, ExternalLink, FileText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { BusinessSettingsPanelShell } from "./BusinessSettingsPanelShell";
import { Button } from "@/components/ui/button";
import { CARETIP_LEGAL_LINKS, careTipLegalPdfUrl, normalizeCareTipUiLanguage } from "@/app/lib/caretipLegalLinks";
import { resolveApiBaseUrl } from "@/app/lib/apiOrigin";
import { openUrlInNewTab } from "@/app/lib/downloadBlobAsFile";

type DocRow = {
  id: "dpa" | "plv" | "terms" | "privacy";
  titleKey: string;
  descKey: string;
  viewHref: string;
  downloadHref?: string;
};

/**
 * Merchant Settings → Privacy & Legal.
 * CareTip-controlled docs (DPA/PLV) open/download on demand — no PDF fetch on dashboard boot.
 * Terms/Privacy open CareTip-hosted IT-Recht pages (third-party managed content).
 */
export function BusinessSettingsPrivacyLegalPanel() {
  const { t, i18n } = useTranslation();
  const apiBase = resolveApiBaseUrl();
  const language = normalizeCareTipUiLanguage(i18n.resolvedLanguage ?? i18n.language);

  const docs: DocRow[] = [
    {
      id: "terms",
      titleKey: "business.settings.privacyLegal.termsTitle",
      descKey: "business.settings.privacyLegal.termsDesc",
      viewHref: CARETIP_LEGAL_LINKS.terms.path,
    },
    {
      id: "privacy",
      titleKey: "business.settings.privacyLegal.privacyTitle",
      descKey: "business.settings.privacyLegal.privacyDesc",
      viewHref: CARETIP_LEGAL_LINKS.privacy.path,
    },
    {
      id: "dpa",
      titleKey: "business.settings.privacyLegal.dpaTitle",
      descKey: "business.settings.privacyLegal.dpaDesc",
      viewHref: careTipLegalPdfUrl("dpa", { apiBase, language }),
      downloadHref: careTipLegalPdfUrl("dpa", { download: true, apiBase, language }),
    },
    {
      id: "plv",
      titleKey: "business.settings.privacyLegal.plvTitle",
      descKey: "business.settings.privacyLegal.plvDesc",
      viewHref: careTipLegalPdfUrl("plv", { apiBase, language }),
      downloadHref: careTipLegalPdfUrl("plv", { download: true, apiBase, language }),
    },
  ];

  return (
    // Match General / Preferences / Notifications: page header owns title; avoid duplicate H2.
    <BusinessSettingsPanelShell embedded>
      <ul className="ct-es-rows">
        {docs.map((doc) => (
          <li key={doc.id} className="ct-es-row ct-bs-doc">
            <div className="ct-bs-doc__main">
              <span className="ct-bs-doc__icon" aria-hidden>
                <FileText className="h-4 w-4" />
              </span>
              <div className="ct-es-row__text">
                <p className="ct-es-row__title">{t(doc.titleKey)}</p>
                <p className="ct-es-row__desc">{t(doc.descKey)}</p>
              </div>
            </div>
            <div className="ct-bs-doc__actions">
              <Button
                type="button"
                variant="outline"
                className="ct-es-btn"
                onClick={() => openUrlInNewTab(doc.viewHref)}
              >
                <ExternalLink className="h-4 w-4" aria-hidden />
                {t("business.settings.privacyLegal.view")}
              </Button>
              {doc.downloadHref ? (
                <Button
                  type="button"
                  variant="outline"
                  className="ct-es-btn"
                  onClick={() => openUrlInNewTab(doc.downloadHref!)}
                  aria-label={`${t("business.settings.privacyLegal.download")}: ${t(doc.titleKey)}`}
                >
                  <Download className="h-4 w-4" aria-hidden />
                  {t("business.settings.privacyLegal.download")}
                </Button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </BusinessSettingsPanelShell>
  );
}
