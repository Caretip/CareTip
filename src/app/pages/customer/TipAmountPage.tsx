import { useNavigate, useSearchParams } from "react-router";
import { useCallback, useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Check, Clock, Lock, Mail, PenLine } from "lucide-react";

/** When the checkout loader switches to "still connecting, keep this page open". */
const CHECKOUT_SLOW_NOTICE_MS = 4000;
import { useTipFlow } from "../../context/TipFlowContext";
import { logClientError } from "../../lib/clientLog";
import { DEV_BYPASS_ENABLED, DEV_MOCK } from "../../lib/devCustomerBypass";
import { markCustomerFlowEntered } from "../../lib/customerFlowGuard";
import {
  isCustomerEmployeeContextReady,
  peekGuestTipEmployee,
  rememberGuestTipEmployee,
  resolveCustomerEmployeeContext,
  type ResolvedCustomerEmployee,
} from "../../lib/resolveCustomerEmployeeContext";
import {
  clearGuestTipCheckoutInFlightForStaleRestore,
  startGuestTipCheckout,
} from "../../lib/startGuestTipCheckout";
import { useStaleExternalStripeStateReset } from "../../hooks/useStaleExternalStripeStateReset";
import {
  tippingVenueFromEmployeeAssignment,
  tippingVenueFromGuestSearchParams,
} from "../../lib/guestEmployeeTippingVenue";
import { formatEur } from "../../lib/formatEur";
import { isTipAmountInRangeEur, MAX_TIP_AMOUNT_EUR, MIN_TIP_AMOUNT_EUR } from "../../lib/tipAmountLimits";
import { parseTipAmountInput, sanitizeTipAmountInput, tipAmountInputState } from "../../lib/guestTipAmountInput";
import { customerFlowUi as cf } from "./customerFlowUi";
import { CustomerFlowShell } from "./CustomerFlowShell";
import { CustomerJourneyBackButton } from "./CustomerJourneyHeader";
import { resolveAppLoadingContextMessage } from "../../lib/appLoadingContexts";
import { CustomerJourneyPrivacyNotice } from "./CustomerJourneyPrivacyNotice";
import { classifyGuestEntryError, GuestEntryErrorState, type GuestEntryError } from "./GuestEntryErrorState";
import { getGuestTipAvailability, type GuestTipAvailability } from "../../lib/api";

export function TipAmountPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const employeeId = searchParams.get("employeeId");
  const returnSlug = searchParams.get("returnSlug");
  const returnBusinessSlug = searchParams.get("returnBusinessSlug");
  const returnEmployeeSlug = searchParams.get("returnEmployeeSlug");
  const urlLocationId = searchParams.get("locationId");
  const urlTableId = searchParams.get("tableId");
  const journeyVenue = useMemo(() => {
    const qs = new URLSearchParams();
    if (urlLocationId) qs.set("locationId", urlLocationId);
    if (urlTableId) qs.set("tableId", urlTableId);
    return tippingVenueFromGuestSearchParams(qs);
  }, [urlLocationId, urlTableId]);
  const {
    businessId,
    employeeId: employeeIdCtx,
    employeeName,
    employeeAvatar,
    tableQrSlug,
    locationId,
    tableId,
    setBusinessId,
    setEmployee,
    setAmount,
    setTippingVenue,
  } = useTipFlow();
  const [selectedAmount, setSelectedAmount] = useState<number | null>(null);
  const [customAmount, setCustomAmount] = useState("");
  const [showCustomInput, setShowCustomInput] = useState(false);
  const [guestEmail, setGuestEmail] = useState("");
  /** Optional receipt email stays one quiet link until the guest asks for it (value kept either way). */
  const [emailOpen, setEmailOpen] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [resolveError, setResolveError] = useState<GuestEntryError | null>(null);
  /** Same gates as checkout, asked up front; null = not known (page behaves as before). */
  const [availability, setAvailability] = useState<GuestTipAvailability | null>(null);
  // After a few seconds on the checkout loader, reassure the guest that it is still working.
  const [checkoutSlow, setCheckoutSlow] = useState(false);
  useEffect(() => {
    if (!processing) {
      setCheckoutSlow(false);
      return;
    }
    const id = window.setTimeout(() => setCheckoutSlow(true), CHECKOUT_SLOW_NOTICE_MS);
    return () => window.clearTimeout(id);
  }, [processing]);
  const resetTipCheckoutLaunch = useCallback(() => {
    clearGuestTipCheckoutInFlightForStaleRestore();
    setProcessing(false);
  }, []);
  useStaleExternalStripeStateReset({
    onReset: resetTipCheckoutLaunch,
    tipCanceled: searchParams,
  });
  const resolveLabelsRef = useRef({
    fallbackTeamMemberLabel: t("tipFlow.common.teamMember"),
    fallbackVenueLabel: t("tipFlow.common.venue"),
  });
  resolveLabelsRef.current = {
    fallbackTeamMemberLabel: t("tipFlow.common.teamMember"),
    fallbackVenueLabel: t("tipFlow.common.venue"),
  };
  const [contextReady, setContextReady] = useState(() =>
    Boolean(
      employeeId &&
        (peekGuestTipEmployee(employeeId) ||
          isCustomerEmployeeContextReady(employeeId, {
            businessId,
            employeeId: employeeIdCtx,
            employeeName,
          })),
    ),
  );

  const applyResolved = (resolved: ResolvedCustomerEmployee) => {
    rememberGuestTipEmployee(resolved);
    setBusinessId(resolved.businessId);
    setEmployee(resolved.employeeId, resolved.employeeName, resolved.employeeAvatar);
    if (!urlLocationId?.trim() && !urlTableId?.trim()) {
      setTippingVenue(
        tippingVenueFromEmployeeAssignment(resolved.locationId, resolved.locationName),
      );
    }
    markCustomerFlowEntered();
    setContextReady(true);
  };

  useLayoutEffect(() => {
    if (!employeeId) return;
    if (
      isCustomerEmployeeContextReady(employeeId, {
        businessId,
        employeeId: employeeIdCtx,
        employeeName,
      })
    ) {
      setContextReady(true);
      return;
    }
    const cached = peekGuestTipEmployee(employeeId);
    if (cached) applyResolved(cached);
    // Apply QR identity before paint so HTML boot can dismiss on the first ready frame.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot hydrate from QR cache
  }, [employeeId]);

  useEffect(() => {
    if (journeyVenue) setTippingVenue(journeyVenue);
  }, [journeyVenue, setTippingVenue]);

  useEffect(() => {
    if (!employeeId) return;
    let cancelled = false;

    if (
      isCustomerEmployeeContextReady(employeeId, {
        businessId,
        employeeId: employeeIdCtx,
        employeeName,
      }) ||
      peekGuestTipEmployee(employeeId)
    ) {
      const cached = peekGuestTipEmployee(employeeId);
      if (cached && !isCustomerEmployeeContextReady(employeeId, {
        businessId,
        employeeId: employeeIdCtx,
        employeeName,
      })) {
        applyResolved(cached);
      } else {
        setContextReady(true);
      }
      return;
    }

    (async () => {
      try {
        const resolved = await resolveCustomerEmployeeContext({
          employeeId,
          returnSlug,
          returnBusinessSlug,
          returnEmployeeSlug,
          ...resolveLabelsRef.current,
        });
        if (cancelled) return;
        applyResolved(resolved);
      } catch (err) {
        if (cancelled) return;
        logClientError("TipAmountPage.resolve", err);
        // Say what happened (staff member gone, no connection) instead of dropping the guest
        // on the marketing homepage without a word.
        setResolveError(classifyGuestEntryError(err, "teamMember"));
      }
    })();

    return () => {
      cancelled = true;
    };
    // Do not depend on TipFlow locationId / journeyVenue / i18n `t`: those
    // change after URL venue hydrate and cancel GET /api/employees/:id.
  }, [
    businessId,
    employeeId,
    employeeIdCtx,
    employeeName,
    navigate,
    returnSlug,
    returnBusinessSlug,
    returnEmployeeSlug,
    setBusinessId,
    setEmployee,
    setTippingVenue,
    urlLocationId,
    urlTableId,
  ]);

  useEffect(() => {
    if (employeeId) return;
    if (DEV_BYPASS_ENABLED) {
      const qs = new URLSearchParams();
      qs.set("employeeId", DEV_MOCK.employeeId);
      navigate(`/tip-amount?${qs.toString()}`, { replace: true });
      return;
    }
    navigate(businessId ? `/qr-landing/${businessId}` : "/", { replace: true });
  }, [employeeId, businessId, navigate]);

  const availabilityEmployeeId = employeeId ?? employeeIdCtx;
  useEffect(() => {
    if (!contextReady || !availabilityEmployeeId || !businessId) return;
    const controller = new AbortController();
    void getGuestTipAvailability(availabilityEmployeeId, businessId, { signal: controller.signal }).then(
      (result) => {
        if (!controller.signal.aborted) setAvailability(result);
      },
    );
    return () => controller.abort();
  }, [contextReady, availabilityEmployeeId, businessId]);
  const tipsUnavailable = availability?.acceptingTips === false ? availability.reason : null;

  useEffect(() => {
    if (searchParams.get("canceled") === "1") {
      toast.message(t("tipFlow.payment.canceledTitle"), {
        description: t("tipFlow.payment.canceledDesc"),
      });
    }
  }, [searchParams, t]);

  const presetAmounts = [5, 10, 15];

  const handleAmountSelect = (amount: number) => {
    setSelectedAmount(amount);
    setShowCustomInput(false);
    setCustomAmount("");
  };

  const handleCustomClick = () => {
    setShowCustomInput(true);
    setSelectedAmount(null);
  };

  const handleCustomInput = (value: string) => {
    // Ignore keystrokes that would not be an amount ("7,5,0", letters): the field keeps what was valid.
    const next = sanitizeTipAmountInput(value);
    if (next == null) return;
    setCustomAmount(next);
    const amount = parseTipAmountInput(next);
    setSelectedAmount(amount != null && isTipAmountInRangeEur(amount) ? amount : null);
  };
  const customAmountState = tipAmountInputState(customAmount);

  const handleBack = () => {
    if (returnBusinessSlug && returnEmployeeSlug) {
      navigate(
        `/${encodeURIComponent(returnBusinessSlug)}/${encodeURIComponent(returnEmployeeSlug)}?preview=1`,
      );
      return;
    }
    if (returnSlug) {
      navigate(`/staff/${returnSlug}?preview=1`);
      return;
    }
    if (tableQrSlug) {
      navigate(`/table/${encodeURIComponent(tableQrSlug)}`);
      return;
    }
    navigate(businessId ? `/qr-landing/${businessId}` : "/", { replace: true });
  };

  const stripeRedirectMessage = resolveAppLoadingContextMessage("stripeRedirect", t);
  const journeyLoading = !contextReady || processing;
  const journeyLoadingContext = processing ? "stripeRedirect" : "tipPage";

  const isOptionalEmailValid = (value: string): boolean => {
    const trimmed = value.trim();
    if (!trimmed) return true;
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
  };

  const handleContinue = async () => {
    const resolvedEmployeeId = employeeId ?? employeeIdCtx;
    if (!selectedAmount || !resolvedEmployeeId) return;
    if (!isTipAmountInRangeEur(selectedAmount)) return;
    if (!businessId) return;
    if (processing) return;
    if (!isOptionalEmailValid(guestEmail)) {
      toast.error(t("tipFlow.tipAmount.invalidEmail"));
      return;
    }
    setAmount(selectedAmount);
    setProcessing(true);
    const result = await startGuestTipCheckout(
      {
        amount: selectedAmount,
        employeeId: resolvedEmployeeId,
        businessId,
        employeeName,
        locationId,
        tableId,
        guestEmail: guestEmail.trim() ? guestEmail.trim() : null,
      },
      t("tipFlow.payment.checkoutStartError"),
      stripeRedirectMessage,
    );
    if (result === "failed") setProcessing(false);
  };

  const employeeDisplayName = employeeName ?? t("tipFlow.common.teamMember");
  const formatTipAmount = (value: number) =>
    formatEur(value, Number.isInteger(value) ? { minFrac: 0, maxFrac: 0 } : { minFrac: 2, maxFrac: 2 });

  if (resolveError) {
    return <GuestEntryErrorState error={resolveError} />;
  }

  if (!employeeId) {
    return (
      <CustomerFlowShell
        hideCareTipLine
        headerVariant="employee"
        employee={{ name: t("tipFlow.common.teamMember") }}
        loading
        loadingContext="tipPage"
        loadingRegistrationKey="customer-tip-journey"
      />
    );
  }

  return (
    <CustomerFlowShell
      hideCareTipLine
      withBottomCta={Boolean(selectedAmount)}
      headerVariant="employee"
      headerLeading={
        <CustomerJourneyBackButton
          label={t("tipFlow.common.back")}
          onClick={handleBack}
          disabled={processing}
        />
      }
        employee={{
          name: employeeDisplayName,
          avatar: employeeAvatar ?? null,
        }}
        stepTitle={tipsUnavailable ? undefined : t("tipFlow.tipAmount.choosePrompt")}
      loading={journeyLoading}
      loadingContext={journeyLoadingContext}
      loadingMessage={processing && checkoutSlow ? t("common.loading.stripeRedirectSlow") : undefined}
      loadingRegistrationKey="customer-tip-journey"
      mainClassName={cf.mainCompact}
      bottomBar={
        selectedAmount && !processing && !tipsUnavailable ? (
          <div className={cf.fixedBottomBar}>
            <div className={cf.fixedBottomInner}>
              <div className={cf.journeyCtaStack}>
                <button
                  type="button"
                  onClick={() => void handleContinue()}
                  disabled={!businessId || processing}
                  className={`${cf.btnPrimaryLg} guest-pay-cta`}
                  aria-busy={processing}
                >
                  <span>{t("tipFlow.tipAmount.continuePayment")}</span>
                  {/* The amount on the button: the guest confirms exactly what they will pay. */}
                  <span className="guest-pay-cta__amount">{formatTipAmount(selectedAmount)}</span>
                </button>
                <p className="guest-trust">
                  <Lock className="h-3.5 w-3.5" strokeWidth={2.25} aria-hidden />
                  {t("tipFlow.qrLanding.secureFooter")}
                </p>
                <CustomerJourneyPrivacyNotice />
              </div>
            </div>
          </div>
        ) : undefined
      }
    >
      {tipsUnavailable ? (
        <section className="guest-notice" role="status" aria-live="polite">
          <span className="guest-notice__icon" aria-hidden>
            <Clock className="h-5 w-5" strokeWidth={2} />
          </span>
          <h2 className="guest-notice__title">
            {tipsUnavailable === "staff"
              ? t("tipFlow.tipAmount.unavailable.staffTitle", { name: employeeDisplayName })
              : t("tipFlow.tipAmount.unavailable.venueTitle")}
          </h2>
          <p className="guest-notice__body">
            {tipsUnavailable === "staff"
              ? t("tipFlow.tipAmount.unavailable.staffBody")
              : t("tipFlow.tipAmount.unavailable.venueBody")}
          </p>
        </section>
      ) : (
      <>
      <section className="guest-amounts space-y-3" aria-label={t("tipFlow.tipAmount.quickSelect")}>
        <div className="grid grid-cols-2 gap-2.5 sm:gap-3">
          {presetAmounts.map((amount) => {
            const on = selectedAmount === amount && !showCustomInput;
            return (
              <button
                key={amount}
                type="button"
                onClick={() => handleAmountSelect(amount)}
                aria-pressed={on}
                className={`${cf.tipPresetTile} guest-amount ${on ? cf.tipPresetOn : cf.tipPresetIdle}`}
              >
                <span className="guest-amount__value tabular-nums">
                  {formatEur(amount, { minFrac: 0, maxFrac: 0 })}
                </span>
                {on ? (
                  <span className="guest-amount__check" aria-hidden>
                    <Check className="h-3.5 w-3.5" strokeWidth={3} />
                  </span>
                ) : null}
              </button>
            );
          })}
          <button
            type="button"
            onClick={handleCustomClick}
            aria-pressed={showCustomInput}
            className={`${cf.tipPresetTile} guest-amount guest-amount--custom flex flex-col justify-center ${
              showCustomInput ? cf.tipPresetOn : cf.tipPresetIdle
            }`}
          >
            <PenLine className="guest-amount__icon h-4 w-4" strokeWidth={2.25} aria-hidden />
            <span className="guest-amount__label">{t("tipFlow.tipAmount.chooseYourAmount")}</span>
          </button>
        </div>

        {showCustomInput ? (
          <div className="guest-custom relative pt-1">
            <label className="sr-only" htmlFor="tip-custom-amount">
              {t("tipFlow.tipAmount.customTip")}
            </label>
            <div className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-xl font-bold text-muted-foreground sm:text-2xl">
              €
            </div>
            <input
              id="tip-custom-amount"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              enterKeyHint="done"
              placeholder={t("tipFlow.tipAmount.amountPlaceholder")}
              value={customAmount}
              onChange={(e) => handleCustomInput(e.target.value)}
              className={cf.inputAmount}
              autoFocus
              aria-invalid={customAmountState === "out_of_range"}
              aria-describedby="tip-custom-amount-hint"
            />
          </div>
        ) : null}
        {showCustomInput ? (
          <p
            id="tip-custom-amount-hint"
            role={customAmountState === "out_of_range" ? "alert" : undefined}
            className={
              customAmountState === "out_of_range"
                ? "text-sm font-medium text-destructive"
                : "text-xs text-muted-foreground"
            }
          >
            {t("tipFlow.tipAmount.rangeHint", {
              min: formatEur(MIN_TIP_AMOUNT_EUR, { minFrac: 0, maxFrac: 0 }),
              max: formatEur(MAX_TIP_AMOUNT_EUR, { minFrac: 0, maxFrac: 0 }),
            })}
          </p>
        ) : null}
      </section>

      {!emailOpen && !guestEmail ? (
        <div className="guest-email guest-email--collapsed pt-1">
          <button
            type="button"
            className="guest-email__toggle"
            onClick={() => setEmailOpen(true)}
            aria-expanded={false}
            disabled={processing}
          >
            <Mail className="h-4 w-4 shrink-0" strokeWidth={2} aria-hidden />
            {t("tipFlow.tipAmount.emailAdd")}
          </button>
        </div>
      ) : (
      <section className="guest-email pt-2" aria-labelledby="tip-guest-email-label">
        <label
          id="tip-guest-email-label"
          htmlFor="tip-guest-email"
          className="mb-1.5 block text-sm font-medium text-foreground"
        >
          {t("tipFlow.tipAmount.emailLabel")}
        </label>
        <p className="mb-2 text-xs text-muted-foreground">{t("tipFlow.tipAmount.emailHint")}</p>
        <input
          id="tip-guest-email"
          type="email"
          inputMode="email"
          autoComplete="email"
          value={guestEmail}
          onChange={(e) => setGuestEmail(e.target.value)}
          placeholder={t("tipFlow.tipAmount.emailPlaceholder")}
          className={cf.inputEmail}
          disabled={processing}
          autoFocus={emailOpen && !guestEmail}
        />
      </section>
      )}
      </>
      )}
    </CustomerFlowShell>
  );
}
