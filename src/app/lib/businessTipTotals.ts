/**
 * Business "Total tips" presentation (audit P3-1). Every figure comes from the backend; this only
 * chooses which one to show. Net (after Stripe-confirmed refunds and lost disputes) is the headline;
 * an older server without net figures falls back to gross. Never computed in the browser.
 */
export type BusinessTipTotalsInput = {
  totalCustomerTipsEur: number;
  refundedEur?: number;
  disputesLostEur?: number;
  netCustomerTipsEur?: number;
};

export function businessTipTotals(m: BusinessTipTotalsInput | null | undefined): {
  headlineEur: number | null;
  grossEur: number | null;
  returnedEur: number;
  hasReturns: boolean;
} {
  if (!m) return { headlineEur: null, grossEur: null, returnedEur: 0, hasReturns: false };
  const returnedEur = (m.refundedEur ?? 0) + (m.disputesLostEur ?? 0);
  const headline = typeof m.netCustomerTipsEur === "number" ? m.netCustomerTipsEur : m.totalCustomerTipsEur;
  return {
    headlineEur: headline,
    grossEur: m.totalCustomerTipsEur,
    returnedEur,
    hasReturns: returnedEur >= 0.005 && typeof m.netCustomerTipsEur === "number",
  };
}
