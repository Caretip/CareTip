import { Link } from "react-router";
import { Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";
import { UpgradeCta } from "./UpgradeCta";
import { cn } from "@/lib/utils";

type TeamGrowthUpgradeNoticeProps = {
  className?: string;
  /**
   * `entitlement` (default): no team management on the current plan.
   * `limit`: Basic team limit reached (occupied / limit shown, pending invitations included);
   * the CTA targets Pro, where the team is unlimited.
   */
  variant?: "entitlement" | "limit";
  occupied?: number;
  limit?: number;
};

/** Upgrade notice for team invite / add-staff actions — not an error state. */
export function TeamGrowthUpgradeNotice({
  className,
  variant = "entitlement",
  occupied = 0,
  limit = 0,
}: TeamGrowthUpgradeNoticeProps) {
  const { t } = useTranslation();
  const isLimit = variant === "limit";
  const titleId = isLimit ? "team-limit-notice-title" : "team-growth-notice-title";

  return (
    <section
      className={cn(
        "relative overflow-hidden rounded-2xl border border-primary/15 bg-gradient-to-br from-primary/[0.05] via-card to-muted/35 p-5 shadow-[0_8px_30px_-12px_rgba(15,23,42,0.1)] sm:p-6",
        className,
      )}
      aria-labelledby={titleId}
    >
      <div className="pointer-events-none absolute -right-10 -top-10 h-28 w-28 rounded-full bg-primary/[0.05]" aria-hidden />
      <div className="relative flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1.5">
          <p className="text-xs font-semibold uppercase tracking-wide text-primary">
            {t(isLimit ? "business.team.limitNotice.eyebrow" : "business.team.upgradeNotice.eyebrow")}
          </p>
          <h2 id={titleId} className="text-base font-semibold tracking-tight text-foreground sm:text-lg">
            {isLimit
              ? t(
                  occupied > limit ? "business.team.limitNotice.titleOver" : "business.team.limitNotice.title",
                  { occupied, limit },
                )
              : t("business.team.upgradeNotice.title")}
          </h2>
          <p className="max-w-xl text-sm leading-relaxed text-muted-foreground">
            {isLimit ? t("business.team.limitNotice.body", { limit }) : t("business.team.upgradeNotice.body")}
          </p>
        </div>
        <div className="flex shrink-0 flex-col gap-2 sm:items-end">
          {isLimit ? (
            <UpgradeCta className="w-full sm:w-auto" />
          ) : (
            <UpgradeCta featureKey="teamManagement" className="w-full sm:w-auto" />
          )}
          <Link
            to="/dashboard/billing/subscription"
            className="inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-xl border border-border bg-background px-4 text-sm font-semibold text-foreground transition-colors hover:bg-muted/50 sm:w-auto"
          >
            <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden />
            {t("business.team.upgradeNotice.viewPlans")}
          </Link>
        </div>
      </div>
    </section>
  );
}
