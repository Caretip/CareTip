import { Outlet } from "react-router";
import { useTranslation } from "react-i18next";
import { MessageSquareHeart } from "lucide-react";
import { BusinessModuleWorkspaceHeader } from "../../../components/business/BusinessModuleWorkspaceHeader";
import { PremiumModuleFeatureGate } from "../../../components/subscription/PremiumModuleFeatureGate";
import { businessUi } from "@/app/components/business/businessDashboardUi";

/** Customer feedback is Pro: Basic sees the dashboard Pro upgrade card (same as Tips → Analytics). */
export function BusinessCustomersLayout() {
  const { t } = useTranslation();

  return (
    <div className={businessUi.modulePageShell}>
      <div className={businessUi.modulePageContained}>
        <PremiumModuleFeatureGate featureKey="customerFeedback">
          <BusinessModuleWorkspaceHeader
            personality="customers"
            badge={t("business.customers.eyebrow")}
            icon={MessageSquareHeart}
            title={t("business.customers.title")}
            subtitle={t("business.customers.feedbackPageDesc")}
            hideSubtitleOnMobile
          />
          <Outlet />
        </PremiumModuleFeatureGate>
      </div>
    </div>
  );
}
