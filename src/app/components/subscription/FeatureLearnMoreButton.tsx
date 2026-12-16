import { useTranslation } from "react-i18next";
import { ArrowRight } from "lucide-react";
import type { FeatureKey } from "@/app/lib/subscriptionCapabilities";
import type { FeatureInfoIntent } from "./FeatureInfoDrawerContext";
import { useOptionalFeatureInfoDrawer } from "./FeatureInfoDrawerContext";
import { cn } from "@/lib/utils";

type FeatureLearnMoreButtonProps = {
  featureKey: FeatureKey;
  intent?: FeatureInfoIntent;
  className?: string;
};

export function FeatureLearnMoreButton({
  featureKey,
  intent = "upgrade",
  className,
}: FeatureLearnMoreButtonProps) {
  const { t } = useTranslation();
  const drawer = useOptionalFeatureInfoDrawer();

  if (!drawer) return null;

  return (
    <button
      type="button"
      className={cn("caretip-text-link text-sm", className)}
      onClick={() => drawer.openFeatureInfo(featureKey, intent)}
    >
      {t("business.dashboard.preview.learnMore")}
      <ArrowRight className="caretip-text-link__icon" aria-hidden />
    </button>
  );
}
