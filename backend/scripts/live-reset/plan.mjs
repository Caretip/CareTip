/** Builds the reset plan from the live catalog and the approvals file. Nothing here writes. */
import { codeHash } from "./secure.mjs";
import { DECISIONS, PLAN_VERSION, TABLES, UNTOUCHED } from "./tablePlan.mjs";
import { assertFullVisibility, catalog, countAll, identity, list, lit, num, q, refuse, rows, schemaFingerprint, sha, stripeIdScan } from "./db.mjs";

const UTC = "(now() AT TIME ZONE 'UTC')";

function accountSets(a) {
  const pick = (o, v) => Object.entries(o ?? {}).filter(([, x]) => x === v).map(([k]) => k).sort();
  return {
    businessesDelete: pick(a?.accounts?.businesses, "delete"),
    businessesKeep: pick(a?.accounts?.businesses, "keep"),
    usersDelete: pick(a?.accounts?.users, "delete"),
    superAdmins: [...new Set(a?.accounts?.preserveSuperAdminIds ?? [])].sort(),
    grantsRevoke: pick(a?.accounts?.sponsoredGrants, "revoke"),
    grantsKeep: pick(a?.accounts?.sponsoredGrants, "keep"),
    keepPlans: [...new Set(a?.accounts?.keepNonStripePlanBusinessIds ?? [])].sort(),
  };
}

/**
 * Per table: the exact predicate of rows that will go, i.e. the rule's rows plus every row an
 * ON DELETE CASCADE would remove. EXECUTE deletes all of them explicitly, children first, so a
 * cascade never removes a row that was not counted and archived.
 */
function buildPredicates(cat, a) {
  const s = accountSets(a);
  const base = {};
  for (const n of cat.tables) {
    const spec = TABLES[n];
    const parts = [];
    if (spec.rule === "all") parts.push("TRUE");
    if (spec.rule.startsWith("decision:") && a?.decisions?.[spec.rule.slice(9)] === "archive_delete") parts.push(spec.where ?? "TRUE");
    if (spec.rule.startsWith("decision:") && a?.decisions?.[spec.rule.slice(9)] === "archive_delete_all") parts.push("TRUE");
    if (n === "setup_notification_states") {
      parts.push(spec.where);
      if (s.businessesDelete.length) parts.push(`"business_id" IN (${list(s.businessesDelete)})`);
    }
    if (n === "businesses" && s.businessesDelete.length) parts.push(`"id" IN (${list(s.businessesDelete)})`);
    if (n === "User" && s.usersDelete.length) parts.push(`"id" IN (${list(s.usersDelete)})`);
    if (n === "platform_product_feedback" && s.usersDelete.length) parts.push(`"user_id" IN (${list(s.usersDelete)})`);
    base[n] = parts;
  }
  const memo = {};
  const visit = (n, stack) => {
    if (Object.hasOwn(memo, n)) return memo[n];
    if (base[n].includes("TRUE")) return (memo[n] = "TRUE");
    if (stack.includes(n)) refuse(`Cascade cycle at ${n}`);
    const parts = [...base[n]];
    for (const f of cat.fks.filter((x) => x.child === n && x.del === "c")) {
      const p = visit(f.parent, [...stack, n]);
      if (p !== null) parts.push(`${q(n)}.${q(f.child_cols[0])} IN (SELECT ${q(f.parent_cols[0])} FROM ${q(f.parent)} WHERE ${p})`);
    }
    return (memo[n] = parts.length ? parts.map((x) => `(${x})`).join(" OR ") : null);
  };
  for (const n of cat.tables) visit(n, []);
  if (memo._prisma_migrations !== null) refuse("Migration history must never be in the plan");
  for (const [n, p] of Object.entries(memo)) if (TABLES[n].rule === "none" && p !== null) refuse(`${n} is protected but a cascade reaches it`);
  return memo;
}

/** Children before parents. */
function deletionOrder(cat, pred) {
  const pending = new Set(cat.tables.filter((n) => pred[n] !== null));
  const order = [];
  while (pending.size) {
    const ready = [...pending].filter((n) => !cat.fks.some((f) => f.parent === n && f.child !== n && pending.has(f.child))).sort();
    if (!ready.length) refuse(`Dependency cycle: ${[...pending].join(", ")}`);
    for (const n of ready) { order.push(n); pending.delete(n); }
  }
  return order;
}

function buildUpdates(a) {
  const s = accountSets(a);
  const keepPlan = s.keepPlans.length ? `("business_id" IN (${list(s.keepPlans)}) AND "stripe_subscription_id" IS NULL)` : "FALSE";
  const trial = a?.decisions?.subscriptionTrialHistory === "keep"
    ? `"trial_expired_at"=CASE WHEN "status"='trialing' AND "trial_expired_at" IS NULL THEN ${UTC} ELSE "trial_expired_at" END`
    : `"trial_source"=NULL,"trial_started_at"=NULL,"trial_ends_at"=NULL,"trial_expired_at"=NULL`;
  return [
    { id: "access_tokens_invalidated", table: "User", why: "Open access tokens stop working; password and MFA stay", where: "TRUE",
      set: `"auth_token_version"="auth_token_version"+1` },
    { id: "subscriptions_to_internal_basic", table: "subscriptions", why: "No test subscription may grant Pro", where: `NOT ${keepPlan}`,
      set: `"plan_key"='basic',"status"='active',"billing_cycle"='monthly',"platform_fee_cents"=NULL,"is_trial"=FALSE,"trial_reminder_sent"=NULL,"current_period_start"=NULL,"current_period_end"=NULL,"renewal_date"=NULL,"cancel_at_period_end"=FALSE,"canceled_at"=NULL,"cancellation_effective"=NULL,"stripe_customer_id"=NULL,"stripe_subscription_id"=NULL,"stripe_price_id"=NULL,${trial},"updated_at"=${UTC}` },
    { id: "kept_plans_unlink_stripe", table: "subscriptions", why: "Approved non-Stripe plans keep the plan, not Stripe ids",
      where: `${keepPlan} AND ("stripe_customer_id" IS NOT NULL OR "stripe_price_id" IS NOT NULL)`,
      set: `"stripe_customer_id"=NULL,"stripe_price_id"=NULL,"updated_at"=${UTC}` },
    { id: "businesses_unlink_stripe", table: "businesses", why: "No test account or customer may be used in Live", where: "TRUE",
      set: `"stripe_account_id"=NULL,"stripe_connect_status"='not_connected',"stripe_charges_enabled"=FALSE,"stripe_payouts_enabled"=FALSE,"stripe_details_submitted"=FALSE,"stripe_connect_disabled_reason"=NULL,"stripe_connect_requirements_due"=0,"stripe_connect_updated_at"=NULL,"bank_payout_next_scheduled_at"=NULL,"stripe_customer_id"=NULL` },
    { id: "businesses_tier_matches_plan", table: "businesses", why: "The stored tier must match the reset plan", where: "TRUE",
      set: `"subscription_tier"=(SELECT s."plan_key"::text::"BusinessSubscriptionTier" FROM "subscriptions" s WHERE s."business_id"="businesses"."id")` },
    ...(a?.decisions?.printOrders === "archive_delete" ? [{ id: "print_free_quota_reset", table: "businesses", why: "Free print quota used by a test order",
      where: `"physical_qr_free_order_used_at" IS NOT NULL`, set: `"physical_qr_free_order_used_at"=NULL` }] : []),
    ...(a?.decisions?.employeeInactivityBaseline === "reset_now" ? [{ id: "employee_inactivity_baseline", table: "employees",
      why: "Without tips, the 45-day job would pause every older employee on its next run",
      where: `"is_deleted"=FALSE AND ("receiving_paused_at" IS NULL OR "receiving_paused_reason"='no_eligible_tip')`,
      set: `"receiving_resumed_at"=${UTC},"receiving_paused_at"=NULL,"receiving_paused_reason"=NULL,"inactivity_warning_sent_at"=NULL,"inactivity_admin_notified_at"=NULL` }] : []),
    ...(s.grantsRevoke.length ? [{ id: "sponsored_grants_revoked", table: "sponsored_access_grants", why: "Grants marked revoke",
      where: `"id" IN (${list(s.grantsRevoke)})`, set: `"status"='revoked',"updated_at"=${UTC}` }] : []),
  ];
}

/** Any way the plan could touch an UNTOUCHED table, or an UNTOUCHED table that is missing. */
export function untouchedViolations({ pred, planned, order, updates, cascades }) {
  return UNTOUCHED.flatMap((t) => [
    pred[t] !== null && "has a delete rule or is missing",
    planned[t] !== 0 && "has rows planned for deletion",
    order.includes(t) && "is in the deletion order",
    updates.some((u) => u.table === t) && "has an update",
    cascades.some((x) => x.child === t) && "is reached by a foreign key effect",
  ].filter(Boolean).map((why) => `${t} must stay untouched but ${why}`));
}

/** Reads the whole plan. Used by DRY RUN, and again by EXECUTE inside its locked transaction. */
export async function inspect(c, tgt, a) {
  await assertFullVisibility(c);
  const cat = await catalog(c);
  const id = await identity(c, tgt);
  const schema = await schemaFingerprint(c);
  const s = accountSets(a);
  const pred = buildPredicates(cat, a);
  const order = deletionOrder(cat, pred);
  const counts = await countAll(c, cat);
  const blockers = [];
  const risks = [];
  const going = (t) => `((${pred[t] ?? "FALSE"}) IS TRUE)`;

  const planned = {};
  for (const n of cat.tables) planned[n] = pred[n] === null ? 0 : await num(c, `SELECT count(*) n FROM ${q(n)} WHERE ${pred[n]}`);

  const cascades = [];
  for (const f of cat.fks) {
    if (pred[f.parent] === null) continue;
    const hit = `${q(f.child)}.${q(f.child_cols[0])} IN (SELECT ${q(f.parent_cols[0])} FROM ${q(f.parent)} WHERE ${pred[f.parent]})`;
    if (f.del === "c") {
      cascades.push({ fk: f.conname, child: f.child, parent: f.parent, action: "CASCADE, deleted explicitly", rows: await num(c, `SELECT count(*) n FROM ${q(f.child)} WHERE ${hit}`) });
      continue;
    }
    const n = await num(c, `SELECT count(*) n FROM ${q(f.child)} WHERE ${hit} AND NOT ${going(f.child)}`);
    if (!n) continue;
    if (f.del === "n") cascades.push({ fk: f.conname, child: f.child, parent: f.parent, action: "SET NULL on kept rows", setNull: true, column: f.child_cols[0], rows: n });
    else blockers.push(`${n} kept row(s) in ${f.child} still need rows planned for deletion in ${f.parent} (${f.conname})`);
  }

  const updates = [];
  for (const u of buildUpdates(a)) {
    const where = `(${u.where}) AND NOT ${going(u.table)}`;
    updates.push({ ...u, where, rows: await num(c, `SELECT count(*) n FROM ${q(u.table)} WHERE ${where}`) });
  }

  blockers.push(...untouchedViolations({ pred, planned, order, updates, cascades }));

  // Decisions and operator confirmations
  if (!a) blockers.push("No approvals file: every decision is open");
  for (const [k, allowed] of Object.entries(DECISIONS)) {
    if (!allowed.includes(a?.decisions?.[k])) blockers.push(`Decision "${k}" is open (allowed: ${allowed.join(" | ")})`);
  }
  if (a && (!a.approvedBy || !a.approvedAt)) blockers.push("approvedBy / approvedAt are missing");
  for (const k of ["appStopped", "cronPaused", "stripeWebhooksDisabled"]) if (a?.operator?.[k] !== true) blockers.push(`operator.${k} is not confirmed`);

  // Businesses
  const biz = await rows(c, `SELECT id, legal_hold FROM businesses ORDER BY id`);
  const known = new Set(biz.map((b) => b.id));
  const classified = new Set([...s.businessesKeep, ...s.businessesDelete]);
  const open = biz.filter((b) => !classified.has(b.id)).length;
  if (open) blockers.push(`${open} business(es) not classified keep/delete`);
  for (const k of Object.keys(a?.accounts?.businesses ?? {})) if (!known.has(k)) blockers.push(`Approvals name an unknown business: ${k}`);
  const held = biz.filter((b) => b.legal_hold).length;
  if (held) blockers.push(`${held} business(es) are under legal hold: their records may not be removed`);
  for (const k of s.keepPlans) if (!s.businessesKeep.includes(k)) blockers.push(`keepNonStripePlanBusinessIds names a business that is not kept: ${k}`);
  if (s.keepPlans.length) {
    const n = await num(c, `SELECT count(*) n FROM subscriptions WHERE business_id IN (${list(s.keepPlans)}) AND stripe_subscription_id IS NOT NULL`);
    if (n) blockers.push(`${n} plan(s) marked keep come from a Stripe test subscription`);
  }

  // Users
  const adminIds = (await rows(c, `SELECT id FROM "User" WHERE role='SUPER_ADMIN' OR is_platform_admin ORDER BY id`)).map((x) => x.id);
  const unapproved = adminIds.filter((x) => !s.superAdmins.includes(x)).length;
  if (unapproved) blockers.push(`${unapproved} platform admin account(s) not listed in preserveSuperAdminIds (this script never deletes admins)`);
  for (const x of s.superAdmins) if (!adminIds.includes(x)) blockers.push(`preserveSuperAdminIds names an account that is not an admin: ${x}`);
  if (!(await num(c, `SELECT count(*) n FROM "User" WHERE id IN (${list(s.superAdmins)}) AND role='SUPER_ADMIN' AND is_active AND two_factor_enabled`))) blockers.push("No listed Super Admin is active with MFA: access could be lost");
  if (s.usersDelete.length) {
    const D = list(s.usersDelete);
    const found = await num(c, `SELECT count(*) n FROM "User" WHERE id IN (${D})`);
    if (found !== s.usersDelete.length) blockers.push(`${s.usersDelete.length - found} user(s) marked delete do not exist`);
    for (const [label, sql] of [
      ["user(s) marked delete are platform admins", `SELECT count(*) n FROM "User" WHERE id IN (${D}) AND (role='SUPER_ADMIN' OR is_platform_admin)`],
      ["user(s) marked delete are under legal hold", `SELECT count(*) n FROM "User" WHERE id IN (${D}) AND legal_hold`],
      ["user(s) marked delete are employees of kept businesses", `SELECT count(*) n FROM employees WHERE user_id IN (${D}) AND NOT ${going("employees")}`],
      ["account recovery record(s) (security evidence) belong to users marked delete", `SELECT count(*) n FROM account_recovery_requests WHERE user_id IN (${D})`],
    ]) { const n = await num(c, sql); if (n) blockers.push(`${n} ${label}`); }
    const inv = await num(c, `SELECT count(*) n FROM employee_invites WHERE created_by_user_id IN (${D}) AND business_id NOT IN (SELECT id FROM businesses WHERE ${pred.businesses ?? "FALSE"})`);
    if (inv) risks.push(`${inv} invite(s) of kept businesses were created by users marked delete and go too`);
  }
  const leftover = await num(c, `SELECT count(*) n FROM employees WHERE ${going("employees")} AND user_id IS NOT NULL AND user_id NOT IN (${s.usersDelete.length ? list(s.usersDelete) : "''"})`);
  if (leftover) risks.push(`${leftover} employee login(s) of deleted businesses stay as users without an employee record`);
  const openGrants = (await rows(c, `SELECT id FROM sponsored_access_grants WHERE status IN ('active','pending') AND NOT ${going("sponsored_access_grants")}`)).filter((g) => !s.grantsKeep.includes(g.id) && !s.grantsRevoke.includes(g.id)).length;
  if (openGrants) blockers.push(`${openGrants} sponsored access grant(s) not classified keep/revoke`);

  // Evidence against "everything is test data". Only Checkout ids carry the mode.
  const scan = await stripeIdScan(c);
  const live = scan.filter((x) => x.liveSessions);
  if (live.length) blockers.push(`LIVE Stripe Checkout ids (cs_live_) found in ${live.map((x) => `${x.table}.${x.column}`).join(", ")}: not a test-only database`);
  for (const p of a?.protected?.stripeIds ?? []) {
    lit(p);
    for (const x of scan) {
      if (await num(c, `SELECT count(*) n FROM ${q(x.table)} WHERE position($1 IN ${q(x.column)}::text) > 0`, [p])) blockers.push(`A protected Stripe id is present in ${x.table}.${x.column}`);
    }
  }
  const noPi = await num(c, `SELECT count(*) n FROM tips WHERE stripe_payment_intent_id IS NULL`);
  if (noPi) risks.push(`${noPi} tip(s) have no Stripe PaymentIntent (demo, imported or manual)`);

  // Work in flight
  for (const [label, sql] of [
    ["unexpired payment lease(s)", `SELECT count(*) n FROM payment_operation_leases WHERE expires_at > ${UTC}`],
    ["webhook event(s) in progress", `SELECT count(*) n FROM stripe_webhook_events WHERE processing_result='processing' AND processing_claim_expires_at > ${UTC}`],
    ["billing event(s) in progress", `SELECT count(*) n FROM subscription_events WHERE processing_result='processing' AND processing_claim_expires_at > ${UTC}`],
    ["email(s) being sent", `SELECT count(*) n FROM notification_email_deliveries WHERE status='processing' AND lease_until > ${UTC}`],
    ["business payout(s) claimed within 30 minutes", `SELECT count(*) n FROM stripe_connect_scheduled_payout_requests WHERE processing_claimed_at > ${UTC} - interval '30 minutes'`],
    ["employee payout(s) claimed within 30 minutes", `SELECT count(*) n FROM employee_stripe_scheduled_payout_requests WHERE processing_claimed_at > ${UTC} - interval '30 minutes'`],
    ["other active session(s) of this role", `SELECT count(*) n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend' AND usename=current_user AND state IS DISTINCT FROM 'idle'`],
  ]) { const n = await num(c, sql); if (n) blockers.push(`${n} ${label}: the application is not quiet`); }

  const heldWhere = `charge_model='platform_hold' AND stripe_transfer_id IS NULL AND status IN ('held_platform','transfer_failed','transferring')`;
  const exposure = {};
  for (const [k, sql] of Object.entries({
    heldPlatformPayables: `SELECT count(*) n FROM employee_tip_payables WHERE ${heldWhere}`,
    heldWithoutChargeId: `SELECT count(*) n FROM employee_tip_payables WHERE ${heldWhere} AND left(coalesce(stripe_charge_id,''),3)<>'ch_'`,
    businessesWithStripeAccount: `SELECT count(*) n FROM businesses WHERE stripe_account_id IS NOT NULL`,
    employeeStripeAccounts: `SELECT count(*) n FROM employee_stripe_accounts`,
    businessesWithStripeCustomer: `SELECT count(*) n FROM businesses WHERE stripe_customer_id IS NOT NULL`,
    stripeSubscriptions: `SELECT count(*) n FROM subscriptions WHERE stripe_subscription_id IS NOT NULL`,
    nonStripePaidPlans: `SELECT count(*) n FROM subscriptions WHERE stripe_subscription_id IS NULL AND plan_key<>'basic'`,
    pendingRefundOperations: `SELECT count(*) n FROM stripe_refund_operations WHERE status='pending'`,
    unsentEmails: `SELECT count(*) n FROM notification_email_deliveries WHERE status IN ('pending','processing','retry_scheduled')`,
    openLifecycleJobs: `SELECT count(*) n FROM data_lifecycle_jobs WHERE status IN ('pending','running')`,
    employeesPausedWithoutBaselineReset: `SELECT count(*) n FROM employees WHERE NOT is_deleted AND is_active AND activation_status='active' AND receiving_paused_at IS NULL AND coalesce(receiving_resumed_at, created_at) < ${UTC} - interval '45 days'`,
  })) exposure[k] = await num(c, sql);
  if (exposure.heldWithoutChargeId) risks.push(`${exposure.heldWithoutChargeId} held payable(s) without a Stripe charge could cause a REAL transfer in Live`);
  if (exposure.openLifecycleJobs) risks.push(`${exposure.openLifecycleJobs} GDPR lifecycle job(s) are open and stay`);
  if (exposure.nonStripePaidPlans) risks.push(`${exposure.nonStripePaidPlans} paid plan(s) were not created by Stripe; reset unless listed in keepNonStripePlanBusinessIds`);
  if (s.businessesDelete.length) risks.push("Supabase Storage files (logos, avatars, KYC) of deleted accounts are not removed by this script");
  const cleared = new Set([...cat.tables.filter((n) => pred[n] === "TRUE"), "subscriptions", "businesses"]);
  const residual = scan.filter((x) => !cleared.has(x.table));
  if (residual.length) risks.push(`Stripe-looking ids also appear in: ${residual.map((x) => `${x.table}.${x.column} (${x.rows})`).join(", ")}`);

  const planHash = sha({ PLAN_VERSION, code: codeHash(), id, schema: schema.all, approvals: a?._sha ?? null, pred, planned, counts, cascades, updates: updates.map((u) => [u.id, u.where, u.set, u.rows]) });
  return { cat, identity: id, schema, pred, order, counts, planned, cascades, updates, exposure, scan, blockers, risks, planHash };
}

/** Every query must return 0. Run before COMMIT and by verify.mjs (before Live traffic opens). */
export function invariants(a) {
  const s = accountSets(a);
  const out = [];
  for (const [n, spec] of Object.entries(TABLES)) if (spec.rule === "all") out.push([`${n} is empty`, `SELECT count(*) n FROM ${q(n)}`]);
  return [...out,
    ["no print orders remain", `SELECT count(*) n FROM physical_qr_orders`],
    ["no business has a Stripe account, customer, flag or scheduled payout", `SELECT count(*) n FROM businesses WHERE stripe_account_id IS NOT NULL OR stripe_customer_id IS NOT NULL OR stripe_charges_enabled OR stripe_payouts_enabled OR stripe_details_submitted OR stripe_connect_status<>'not_connected' OR bank_payout_next_scheduled_at IS NOT NULL`],
    ["no subscription has a Stripe reference", `SELECT count(*) n FROM subscriptions WHERE stripe_customer_id IS NOT NULL OR stripe_subscription_id IS NOT NULL OR stripe_price_id IS NOT NULL`],
    ["only approved plans are above Basic", `SELECT count(*) n FROM subscriptions WHERE (plan_key<>'basic' OR status<>'active' OR is_trial) AND business_id NOT IN (${s.keepPlans.length ? list(s.keepPlans) : "''"})`],
    ["business tier equals plan", `SELECT count(*) n FROM businesses b LEFT JOIN subscriptions x ON x.business_id=b.id WHERE b.subscription_tier::text IS DISTINCT FROM x.plan_key::text`],
    ["only approved sponsored grants are open", `SELECT count(*) n FROM sponsored_access_grants WHERE status IN ('active','pending') AND id NOT IN (${s.grantsKeep.length ? list(s.grantsKeep) : "''"})`],
    ["Stripe setup prompts are not suppressed", `SELECT count(*) n FROM setup_notification_states WHERE ${TABLES.setup_notification_states.where}`],
    ["no employee is due for an inactivity warning or pause", `SELECT count(*) n FROM employees WHERE NOT is_deleted AND is_active AND activation_status='active' AND receiving_paused_at IS NULL AND coalesce(receiving_resumed_at, created_at) < ${UTC} - interval '30 days'`],
    ["catalogue products exist", `SELECT CASE WHEN count(*)>=2 THEN 0 ELSE 1 END n FROM physical_qr_products`],
    ["all listed admins exist and stay admins", `SELECT ${s.superAdmins.length} - count(*) n FROM "User" WHERE id IN (${list(s.superAdmins)}) AND (role='SUPER_ADMIN' OR is_platform_admin)`],
    ["an active Super Admin with MFA exists", `SELECT CASE WHEN count(*)>0 THEN 0 ELSE 1 END n FROM "User" WHERE id IN (${list(s.superAdmins)}) AND role='SUPER_ADMIN' AND is_active AND two_factor_enabled`],
    ["no unfinished migration", `SELECT count(*) n FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL`],
    ["deleted businesses are gone", `SELECT count(*) n FROM businesses WHERE id IN (${list(s.businessesDelete)})`],
    ["kept businesses are present", `SELECT ${s.businessesKeep.length} - count(*) n FROM businesses WHERE id IN (${list(s.businessesKeep)})`],
    ["deleted users are gone", `SELECT count(*) n FROM "User" WHERE id IN (${list(s.usersDelete)})`],
  ];
}
