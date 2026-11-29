-- Audit P3-6: employee payout evidence must not cascade-delete with an employee (or, through the
-- employee -> business cascade, with a business hard delete). No application code deletes employees
-- (erasure anonymises them), so normal behaviour is unchanged; a delete that would have silently
-- wiped payout history now fails instead. business.service hard delete checks these first and
-- reports a clear "blocked" reason.
ALTER TABLE "employee_stripe_payouts" DROP CONSTRAINT "employee_stripe_payouts_employee_id_fkey";
ALTER TABLE "employee_stripe_payouts" ADD CONSTRAINT "employee_stripe_payouts_employee_id_fkey"
  FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "employee_instant_payout_requests" DROP CONSTRAINT "employee_instant_payout_requests_employee_id_fkey";
ALTER TABLE "employee_instant_payout_requests" ADD CONSTRAINT "employee_instant_payout_requests_employee_id_fkey"
  FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "employee_stripe_scheduled_payout_requests" DROP CONSTRAINT "employee_stripe_scheduled_payout_requests_employee_id_fkey";
ALTER TABLE "employee_stripe_scheduled_payout_requests" ADD CONSTRAINT "employee_stripe_scheduled_payout_requests_employee_id_fkey"
  FOREIGN KEY ("employee_id") REFERENCES "employee_stripe_accounts"("employee_id") ON DELETE RESTRICT ON UPDATE CASCADE;
