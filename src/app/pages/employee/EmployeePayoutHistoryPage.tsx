import { useState } from "react";
import { EmployeePaymentsSectionTabs } from "@/app/components/employee/EmployeePaymentsSectionTabs";
import { useTranslation } from "react-i18next";
import { EmployeePageHeader } from "../../components/employee/EmployeePageHeader";
import { EmployeePayoutActivityList } from "../../components/employee/EmployeePayoutActivityList";
import { EmployeeStripeBankPayoutList } from "../../components/employee/EmployeeStripeBankPayoutList";
import { EmployeeViewInStripeButton } from "../../components/employee/EmployeeViewInStripeButton";
import { employeeUi } from "../../components/employee/employeeDashboardUi";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../components/ui/tabs";
import { PayoutWorkspacePanel } from "../../components/finance/payout/PayoutWorkspacePanel";
import { payoutWorkspaceRoot } from "../../components/finance/payout/payoutWorkspaceClasses";
import { cn } from "@/lib/utils";

/**
 * Payments → Payout history: one ledger card. A segmented switch chooses between CareTip transfers
 * (tips moved to the Stripe account) and bank payouts (Stripe → bank); a one-line hint under it says which.
 */
export function EmployeePayoutHistoryPage() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"caretip" | "bank">("caretip");

  return (
    <div className={cn(employeeUi.page, "employee-payout-history-page")}>
      <div className={cn(employeeUi.pageInner, payoutWorkspaceRoot, "mx-auto max-w-6xl space-y-5 sm:space-y-6")}>
        <EmployeePaymentsSectionTabs />
        <EmployeePageHeader
          kicker={t("dashboardNav.employee.payments")}
          title={t("employee.payouts.history.title")}
          description={t("employee.payouts.history.subtitle")}
          backAriaLabel={t("employee.payouts.backAria")}
          backVariant="subtle"
          actions={
            <div className="w-full min-w-0 sm:w-auto">
              <EmployeeViewInStripeButton className="whitespace-normal" />
            </div>
          }
        />
        <PayoutWorkspacePanel paddingClassName="p-5 sm:p-6">
          <Tabs value={tab} onValueChange={(next) => setTab(next === "bank" ? "bank" : "caretip")} className="gap-0">
            <TabsList
              className="h-auto w-full max-w-full flex-wrap rounded-xl p-1 sm:w-fit"
              aria-label={t("employee.payouts.history.tabsAria")}
            >
              <TabsTrigger
                value="caretip"
                className="h-auto min-h-9 min-w-0 flex-1 whitespace-normal rounded-lg px-3.5 py-1.5 text-center leading-snug sm:flex-none sm:whitespace-nowrap"
              >
                {t("employee.payouts.history.caretipTab")}
              </TabsTrigger>
              <TabsTrigger
                value="bank"
                className="h-auto min-h-9 min-w-0 flex-1 whitespace-normal rounded-lg px-3.5 py-1.5 text-center leading-snug sm:flex-none sm:whitespace-nowrap"
              >
                {t("employee.payouts.history.bankTab")}
              </TabsTrigger>
            </TabsList>
            <p className="caretip-payout-section-lead mt-3 mb-2">
              {tab === "caretip" ? t("employee.payouts.history.caretipHint") : t("employee.payouts.history.bankHint")}
            </p>
            <TabsContent value="caretip" className="mt-0">
              <EmployeePayoutActivityList />
            </TabsContent>
            <TabsContent value="bank" className="mt-0">
              <EmployeeStripeBankPayoutList />
            </TabsContent>
          </Tabs>
        </PayoutWorkspacePanel>
      </div>
    </div>
  );
}
