import React, { lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react';
import {
  createBrowserRouter,
  RouteObject,
  useRouteError,
  isRouteErrorResponse,
  Navigate,
  Outlet,
  useParams,
  useLocation,
} from "react-router";
import { ScrollToTop } from "./components/ScrollToTop";
import { AuthBootstrapLoadingRegistrar } from "./components/AuthBootstrapLoadingRegistrar";
import { AuthPostLoginTransitionRegistrar } from "./components/AuthPostLoginTransitionRegistrar";
import { AuthLogoutTransitionRegistrar } from "./components/AuthLogoutTransitionRegistrar";
import { LanguageChangeLoadingRegistrar } from "./components/LanguageChangeLoadingRegistrar";
import { RouteNavigationLoadingRegistrar } from "./components/RouteNavigationLoadingRegistrar";
import { IdleSessionController } from "./components/IdleSessionController";
import { DeployUpdateRouteObserver } from "./components/DeployUpdateRouteObserver";
import { useMarkAppShellReadyOptional } from "./context/AppLoadingSplashContext";
import { useCompleteHtmlBootAfterPublicPaint } from "./context/AppLoadingManager";
import { RouteChunkBoundary } from "./routing/RouteChunkBoundary";
import {
  routeLazy,
  routeLazyDefault,
  businessLayoutLazy,
  employeeLayoutLazy,
  forgotPasswordPageLazy,
  resetPasswordPageLazy,
  emailChangePageLazy,
  accountRecoveryPageLazy,
  activateEmployeePageLazy,
  verifyEmailPageLazy,
  checkEmailPageLazy,
  unauthorizedPageLazy,
} from './routing/routeLazy';
import { ProtectedRoute } from './components/ProtectedRoute';
import { ApprovedBusinessGate } from './components/ApprovedBusinessGate';
import { PendingVerificationAllowedGate } from './components/PendingVerificationAllowedGate';
import { PendingVerification } from './components/PendingVerification';
import { logClientError } from './lib/clientLog';
import { SignInHandoffCover } from "./components/auth/SignInHandoffCover";
import { DashboardProfilerRoot } from "./hooks/useDashboardRuntimeProfile";
import { useNavigationFlashProbe } from './hooks/useNavigationFlashProbe';
import { CookieConsentRoot } from './components/cookie/CookieConsentRoot';
import { CareTipRouteSeo } from './components/seo/CareTipRouteSeo';
import { applyDocumentSeo } from './lib/seo/documentSeo';
import { resolveForcedNoindexSeo } from './lib/seo/resolveRouteSeo';
import { useTranslation } from 'react-i18next';

/** Optional prompt at the app root: if its code cannot load, the page must still work. */
const PwaInstallPrompt = lazy(() =>
  import('./components/PwaInstallPrompt')
    .then((m) => ({ default: m.PwaInstallPrompt }))
    .catch((err: unknown) => {
      logClientError('routes.PwaInstallPrompt', err);
      return { default: () => null };
    }),
);
import { MarketingShellLayout } from './layouts/MarketingShellLayout';
import { marketingChildRoutes } from './routing/marketingChildRoutes';
import { TipAmountPage } from './pages/customer/TipAmountPage';
import { RatingPage } from './pages/customer/RatingPage';
import { SuccessPage } from './pages/customer/SuccessPage';
import { EmployeeQrEntryPage } from './pages/customer/EmployeeQrEntryPage';
import { QRLandingPage } from './pages/customer/QRLandingPage';
import { JoinPage } from './pages/JoinPage';
import { AuthLogoutHandoffCover } from "./components/auth/AuthLogoutHandoffCover";
import { RootSpaRouteHold } from "./routing/RootSpaRouteHold";
import { AuthBootstrapShell } from "./components/auth/AuthBootstrapShell";
import { useSessionEndNotice } from "./hooks/useSessionEndNotice";
import { isAuthenticatedAppShellPath } from "./lib/publicRoutes";
import { AuthEntrySkeleton } from "./components/auth/AuthEntrySkeleton";
import { requiresAuthBootstrapBeforeLoginPaint } from "./lib/authBootstrapUi";
import {
  authPageLazy,
  getLoadedAuthPage,
  getLoadedPlatformAdminLogin,
  platformAdminLoginPageLazy,
} from "./routing/routeLazy";
import { hasClientSessionHint } from "./lib/authSessionHint";
import { runWhenIdle } from "./lib/runWhenIdle";
import { LandingHeroPersistenceLayer } from "./components/landing/LandingHeroPersistenceLayer";
import { isChunkLoadFailure, isRouteModuleTimeout } from "./lib/chunkLoadRecovery";
import { handleChunkLoadFailure } from "./lib/deployUpdate/runtime";

const AuthPageChunk = lazy(() => authPageLazy().then(({ Component }) => ({ default: Component })));
const PlatformAdminLoginChunk = lazy(() =>
  platformAdminLoginPageLazy().then(({ Component }) => ({ default: Component })),
);

/**
 * Suspends in place, so a sign-out never lands on an empty screen while the chunk loads.
 * The fallback is the page's own frame (AuthEntrySkeleton); the branded loader only while a stored
 * session is being restored. RootSpaRouteHold drew nothing here: these routes are not RR `lazy`, so
 * by the time the chunk suspends the navigation is already idle and #root stayed empty.
 */
function AuthPage() {
  // Code already loaded (prefetch, earlier visit, a Login link or logout that waited for it):
  // render it directly. React.lazy suspends on its first render even for a resolved chunk, which
  // committed the full-screen fallback for a frame or more. Chosen once per mount so a mounted page
  // never switches component type (which would reset the form).
  const [Loaded] = useState(getLoadedAuthPage);
  const { pathname } = useLocation();
  if (Loaded) return <Loaded />;
  return (
    <Suspense
      fallback={
        requiresAuthBootstrapBeforeLoginPaint() ? (
          <AuthBootstrapShell />
        ) : (
          <AuthEntrySkeleton signUp={pathname.endsWith("/signup")} />
        )
      }
    >
      <AuthPageChunk />
    </Suspense>
  );
}

function PlatformAdminLoginPage() {
  const [Loaded] = useState(getLoadedPlatformAdminLogin);
  if (Loaded) return <Loaded />;
  return (
    <Suspense fallback={<AuthBootstrapShell />}>
      <PlatformAdminLoginChunk />
    </Suspense>
  );
}

// A signed-in visitor will land here on logout: have it ready, after the page has settled.
if (typeof window !== "undefined" && hasClientSessionHint()) {
  runWhenIdle(() => void authPageLazy(), 12_000);
}
// auth.css: imported by AuthPage / JoinPage / routeLazy auth helpers — not on every cold route.

const LoaderDiagRuntime = import.meta.env.DEV
  ? React.lazy(() =>
      import('./components/LoaderDiagRuntime').then((m) => ({ default: m.LoaderDiagRuntime })),
    )
  : null;

/** Canonical alias: `/qr/business/:id` → existing `/qr-landing/:id` (no behavior change). */
function RedirectQrBusiness() {
  const { businessId } = useParams<{ businessId: string }>();
  if (!businessId?.trim()) return <Navigate to="/" replace />;
  return <Navigate to={`/qr-landing/${businessId}`} replace />;
}

/** Legacy team directory path → canonical `/{businessSlug}`. */
function RedirectLegacyBusinessDirectory() {
  const { businessSlug } = useParams<{ businessSlug: string }>();
  const s = businessSlug?.trim();
  if (!s) return <Navigate to="/" replace />;
  return <Navigate to={`/${encodeURIComponent(s)}`} replace />;
}

/** Legacy `/platform-admin/businesses/branding-orders/:id` → standalone branding-orders module. */
function LegacyPlatformBrandingOrderRedirect() {
  const { orderId } = useParams<{ orderId: string }>();
  if (!orderId?.trim()) return <Navigate to="/platform-admin/branding-orders" replace />;
  return <Navigate to={`/platform-admin/branding-orders/${encodeURIComponent(orderId)}`} replace />;
}

// Error boundary: never show HTTP codes or raw error details
function ErrorBoundary() {
  const error = useRouteError();
  const markShellReady = useMarkAppShellReadyOptional();
  const completeHtmlBootAfterPublicPaint = useCompleteHtmlBootAfterPublicPaint();
  useLayoutEffect(() => {
    markShellReady?.();
    return completeHtmlBootAfterPublicPaint();
  }, [markShellReady, completeHtmlBootAfterPublicPaint]);

  const { t } = useTranslation();
  const location = useLocation();

  useEffect(() => {
    logClientError('RouteErrorBoundary', error);
  }, [error]);

  useEffect(() => {
    applyDocumentSeo(resolveForcedNoindexSeo(location.pathname, location.search, t));
  }, [location.pathname, location.search, t]);

  const is404 = isRouteErrorResponse(error) && error.status === 404;
  // The page's code did not arrive (dead connection after sleep / network change): offer a fresh
  // load of the same page — not the stale-deploy path, and never a detour via the home page.
  const moduleTimedOut =
    !is404 &&
    (isRouteModuleTimeout(error) || (isRouteErrorResponse(error) && isRouteModuleTimeout(error.data)));
  const chunkFailed =
    !is404 &&
    !moduleTimedOut &&
    (isChunkLoadFailure(error) ||
      (isRouteErrorResponse(error) && isChunkLoadFailure(error.data)));
  const chunkError = chunkFailed ? (isRouteErrorResponse(error) ? error.data : error) : null;
  useEffect(() => {
    if (chunkError) handleChunkLoadFailure(chunkError);
  }, [chunkError]);

  const title = is404
    ? t("common.errorScreen.notFoundTitle")
    : moduleTimedOut
      ? t("common.errorScreen.connectionTitle")
      : chunkFailed
      ? t("common.errorScreen.staleTitle")
      : t("common.errorScreen.routeTitle");
  const message = is404
    ? t("common.errorScreen.notFoundBody")
    : moduleTimedOut
      ? t("common.errorScreen.connectionBody")
      : chunkFailed
      ? t("common.errorScreen.staleBody")
      : t("common.errorScreen.routeBody");

  return (
    <div
      data-caretip-route-ready=""
      className="min-h-screen flex items-center justify-center bg-background"
    >
      <div className="text-center px-4 max-w-md">
        <h1 className="text-2xl sm:text-3xl font-bold mb-4 text-foreground">{title}</h1>
        <p className="mb-6 text-muted-foreground">{message}</p>
        {moduleTimedOut ? (
          <button
            type="button"
            className="inline-block px-6 py-3 rounded-lg bg-primary text-primary-foreground hover:bg-primary-hover transition-colors"
            onClick={() => window.location.reload()}
          >
            {t("common.errorScreen.connectionAction")}
          </button>
        ) : chunkFailed ? (
          <button
            type="button"
            className="inline-block px-6 py-3 rounded-lg bg-primary text-primary-foreground hover:bg-primary-hover transition-colors"
            onClick={() => window.location.reload()}
          >
            {t("common.errorScreen.staleAction")}
          </button>
        ) : (
          <a
            href="/"
            className="inline-block px-6 py-3 rounded-lg bg-primary text-primary-foreground hover:bg-primary-hover transition-colors"
          >
            {t("common.errorScreen.homeAction")}
          </a>
        )}
      </div>
    </div>
  );
}

/** Inside the app, says why the session ended before the guard leaves for the login page. */
function SessionEndNotice() {
  const { pathname } = useLocation();
  useSessionEndNotice(isAuthenticatedAppShellPath(pathname));
  return null;
}

function RootLayout() {
  const markAppShellReady = useMarkAppShellReadyOptional();
  useNavigationFlashProbe();

  useLayoutEffect(() => {
    markAppShellReady?.();
  }, [markAppShellReady]);

  return (
    <>
      {import.meta.env.DEV && LoaderDiagRuntime ? (
        <React.Suspense fallback={null}>
          <LoaderDiagRuntime />
        </React.Suspense>
      ) : null}
      <SessionEndNotice />
      <IdleSessionController />
      <DeployUpdateRouteObserver />
      <ScrollToTop />
      <CareTipRouteSeo />
      <SignInHandoffCover />
      <AuthLogoutHandoffCover />
      <RootSpaRouteHold />
      <LandingHeroPersistenceLayer />
      <DashboardProfilerRoot />
      <RouteNavigationLoadingRegistrar>
        <AuthBootstrapLoadingRegistrar>
          <AuthLogoutTransitionRegistrar>
            <AuthPostLoginTransitionRegistrar>
              <LanguageChangeLoadingRegistrar>
                <RouteChunkBoundary variant="minimal" registrationKey="root-route">
                  <Outlet />
                </RouteChunkBoundary>
              </LanguageChangeLoadingRegistrar>
            </AuthPostLoginTransitionRegistrar>
          </AuthLogoutTransitionRegistrar>
        </AuthBootstrapLoadingRegistrar>
      </RouteNavigationLoadingRegistrar>
      <CookieConsentRoot />
      <Suspense fallback={null}>
        <PwaInstallPrompt />
      </Suspense>
    </>
  );
}

const routes: RouteObject[] = [
  {
    element: <RootLayout />,
    errorElement: <ErrorBoundary />,
    children: [
  {
    path: '/',
    // Eager marketing shell + eager index landing — lazy siblings suspend inside the outlet only.
    Component: MarketingShellLayout,
    errorElement: <ErrorBoundary />,
    children: marketingChildRoutes,
  },
  {
    path: '/create-rule',
    element: <Navigate to="/" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/create-skill',
    element: <Navigate to="/" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/auth',
    // Not RR `lazy`, which does not suspend Outlet: logout would white-screen. See AuthPage below.
    Component: AuthPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/login',
    Component: AuthPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/mobile-auth',
    lazy: routeLazy(() => import('./pages/MobileAuthHandoffPage'), 'MobileAuthHandoffPage'),
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/auth/google/complete',
    lazy: routeLazy(() => import('./pages/GoogleOAuthCompletePage'), 'GoogleOAuthCompletePage'),
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/auth/facebook/complete',
    lazy: routeLazy(() => import('./pages/FacebookOAuthCompletePage'), 'FacebookOAuthCompletePage'),
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/business/login',
    element: <Navigate to="/login" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/employee/login',
    Component: AuthPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/awaiting-approval',
    lazy: async () => {
      const { BusinessAwaitingApprovalPage } = await import('./pages/business/BusinessAwaitingApprovalPage');
      function AwaitingApprovalRoute() {
        return (
          <ProtectedRoute allowedRoles={['business']}>
            <BusinessAwaitingApprovalPage />
          </ProtectedRoute>
        );
      }
      return { Component: AwaitingApprovalRoute };
    },
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/onboarding',
    lazy: async () => {
      const { BusinessOnboardingPage } = await import('./pages/BusinessOnboardingPage');
      function OnboardingRoute() {
        return (
          <ProtectedRoute allowedRoles={['business']}>
            <BusinessOnboardingPage />
          </ProtectedRoute>
        );
      }
      return { Component: OnboardingRoute };
    },
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/subscription/success',
    lazy: async () => {
      const { SubscriptionSuccessPage } = await import('./pages/SubscriptionSuccessPage');
      function SubscriptionSuccessRoute() {
        return (
          <ProtectedRoute allowedRoles={['business']}>
            <SubscriptionSuccessPage />
          </ProtectedRoute>
        );
      }
      return { Component: SubscriptionSuccessRoute };
    },
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/subscription/canceled',
    lazy: async () => {
      const { SubscriptionCanceledPage } = await import('./pages/SubscriptionCanceledPage');
      function SubscriptionCanceledRoute() {
        return (
          <ProtectedRoute allowedRoles={['business']}>
            <SubscriptionCanceledPage />
          </ProtectedRoute>
        );
      }
      return { Component: SubscriptionCanceledRoute };
    },
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/get-started',
    element: <Navigate to="/signup" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/join',
    Component: JoinPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/join/signup',
    Component: AuthPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/join/:code',
    Component: JoinPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/signup',
    Component: AuthPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/forgot-password',
    lazy: forgotPasswordPageLazy,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/reset-password/:token',
    lazy: resetPasswordPageLazy,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/activate',
    lazy: activateEmployeePageLazy,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/account/recovery/:step?',
    lazy: accountRecoveryPageLazy,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/account/email-change/:step',
    lazy: emailChangePageLazy,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/verify-email',
    lazy: checkEmailPageLazy,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/check-email',
    element: <Navigate to="/verify-email" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/verify',
    lazy: verifyEmailPageLazy,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/unauthorized',
    lazy: unauthorizedPageLazy,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/verification-pending',
    element: (
      <ProtectedRoute allowedRoles={['business']}>
        <PendingVerificationAllowedGate />
      </ProtectedRoute>
    ),
    errorElement: <ErrorBoundary />,
    children: [{ index: true, Component: PendingVerification }],
  },
  {
    path: '/dashboard',
    element: (
      <ProtectedRoute allowedRoles={['business']}>
        <ApprovedBusinessGate />
      </ProtectedRoute>
    ),
    errorElement: <ErrorBoundary />,
    children: [
      {
        lazy: businessLayoutLazy,
        children: [
      { index: true, lazy: routeLazy(() => import('./pages/business/BusinessDashboard'), 'BusinessDashboard') },
      { path: 'settings', lazy: routeLazy(() => import('./pages/business/BusinessSettingsPage'), 'BusinessSettingsPage') },
      { path: 'profile', element: <Navigate to="/dashboard/settings?section=business" replace /> },
      { path: 'profile-settings', element: <Navigate to="/dashboard/settings?section=general" replace /> },
      { path: 'tip-distribution', element: <Navigate to="/dashboard/tips/tip-distribution" replace /> },
      /* —— Tips module —— */
      {
        path: 'tips',
        lazy: routeLazy(() => import('./pages/business/tips/BusinessTipsLayout'), 'BusinessTipsLayout'),
        children: [
          { index: true, element: <Navigate to="/dashboard/tips/transactions" replace /> },
          { path: 'tip-distribution', lazy: routeLazy(() => import('./pages/business/TipDistributionPage'), 'TipDistributionPage') },
          { path: 'live', lazy: routeLazy(() => import('./pages/business/tips/BusinessActivityCenterPage'), 'BusinessActivityCenterPage') },
          { path: 'transactions', lazy: routeLazy(() => import('./pages/business/tips/BusinessTipsTransactionsPage'), 'BusinessTipsTransactionsPage') },
          { path: 'analytics', lazy: routeLazy(() => import('./pages/business/tips/BusinessTipsAnalyticsPage'), 'BusinessTipsAnalyticsPage') },
        ],
      },
      /* —— Team module —— */
      {
        path: 'team',
        lazy: routeLazy(() => import('./pages/business/team/BusinessTeamLayout'), 'BusinessTeamLayout'),
        children: [
          { index: true, element: <Navigate to="/dashboard/team/employees" replace /> },
          { path: 'employees', lazy: routeLazy(() => import('./pages/business/team/BusinessTeamEmployeesPage'), 'BusinessTeamEmployeesPage') },
          { path: 'goals', element: <Navigate to="/dashboard/team/employees" replace /> },
          { path: 'performance', lazy: routeLazy(() => import('./pages/business/team/BusinessTeamPerformancePage'), 'BusinessTeamPerformancePage') },
          { path: 'top-performers', element: <Navigate to="/dashboard/team/performance?tab=leaderboard" replace /> },
        ],
      },
      /* —— QR Studio module —— */
      {
        path: 'qr-studio',
        lazy: routeLazy(() => import('./pages/business/qr-studio/QrStudioLayout'), 'QrStudioLayout'),
        children: [
          { index: true, element: <Navigate to="/dashboard/qr-studio/business" replace /> },
          { path: 'overview', element: <Navigate to="/dashboard/qr-studio/business" replace /> },
          { path: 'business', lazy: routeLazy(() => import('./pages/business/qr-studio/QrStudioBusinessPage'), 'QrStudioBusinessPage') },
          { path: 'gallery', element: <Navigate to="/dashboard/qr-studio/business" replace /> },
          { path: 'employees', lazy: routeLazy(() => import('./pages/business/qr-studio/QrStudioEmployeesPage'), 'QrStudioEmployeesPage') },
          { path: 'locations', lazy: routeLazy(() => import('./pages/business/qr-studio/QrStudioLocationsPage'), 'QrStudioLocationsPage') },
          { path: 'print', lazy: routeLazy(() => import('./pages/business/qr-studio/QrStudioPrintPage'), 'QrStudioPrintPage') },
          { path: 'orders', lazy: routeLazy(() => import('./pages/business/qr-studio/QrStudioOrdersPage'), 'QrStudioOrdersPage') },
          { path: 'orders/:orderId', lazy: routeLazy(() => import('./pages/business/qr-studio/PhysicalQrOrderDetailPage'), 'PhysicalQrOrderDetailPage') },
          { path: 'templates', element: <Navigate to="/dashboard/qr-studio/print" replace /> },
          { path: 'branding/orders/:orderId', lazy: routeLazy(() => import('./pages/business/qr-studio/PhysicalQrOrderDetailPage'), 'PhysicalQrOrderDetailPage') },
          { path: 'branding', element: <Navigate to="/dashboard/qr-studio/print" replace /> },
          { path: 'tables', lazy: routeLazy(() => import('./pages/business/qr-studio/QrStudioTablesPage'), 'QrStudioTablesPage') },
          { path: 'downloads', element: <Navigate to="/dashboard/qr-studio/business" replace /> },
        ],
      },
      /* —— Customers module —— */
      {
        path: 'customers',
        lazy: routeLazy(() => import('./pages/business/customers/BusinessCustomersLayout'), 'BusinessCustomersLayout'),
        children: [
          { index: true, element: <Navigate to="/dashboard/customers/feedback" replace /> },
          { path: 'feedback', lazy: routeLazy(() => import('./pages/business/customers/BusinessCustomersFeedbackPage'), 'BusinessCustomersFeedbackPage') },
          { path: 'reviews', element: <Navigate to="/dashboard/customers/feedback" replace /> },
        ],
      },
      /* —— Billing module —— */
      {
        path: 'billing',
        lazy: routeLazy(() => import('./pages/business/billing/BusinessBillingLayout'), 'BusinessBillingLayout'),
        children: [
          { index: true, element: <Navigate to="/dashboard/billing/subscription" replace /> },
          { path: 'subscription', lazy: routeLazy(() => import('./pages/business/billing/BusinessBillingSubscriptionPage'), 'BusinessBillingSubscriptionPage') },
          { path: 'invoices', lazy: routeLazy(() => import('./pages/business/billing/BusinessBillingSubPages'), 'BusinessBillingInvoicesPage') },
          { path: 'payment-methods', lazy: routeLazy(() => import('./pages/business/billing/BusinessBillingSubPages'), 'BusinessBillingPaymentMethodsPage') },
          { path: 'payouts', element: <Navigate to="/dashboard/stripe/payouts" replace /> },
          { path: 'history', lazy: routeLazy(() => import('./pages/business/billing/BusinessBillingSubPages'), 'BusinessBillingHistoryPage') },
        ],
      },
      /* —— Stripe Connect (tips / payouts — not SaaS billing) —— */
      {
        path: 'stripe',
        lazy: routeLazy(() => import('./pages/business/stripe/BusinessStripeLayout'), 'BusinessStripeLayout'),
        children: [
          { index: true, element: <Navigate to="/dashboard/stripe/connect" replace /> },
          { path: 'connect', lazy: routeLazy(() => import('./pages/business/stripe/BusinessStripePages'), 'BusinessStripeConnectPage') },
          { path: 'payouts', lazy: routeLazy(() => import('./pages/business/stripe/BusinessStripePages'), 'BusinessStripePayoutsPage') },
          { path: 'disputes', lazy: routeLazy(() => import('./pages/disputes/ParticipantDisputesPages'), 'BusinessStripeDisputesPage') },
        ],
      },
      { path: 'locations', lazy: routeLazy(() => import('./pages/business/LocationsPage'), 'LocationsPage') },
      /* Legacy redirects */
      { path: 'staff-management', element: <Navigate to="/dashboard/team/employees" replace /> },
      { path: 'qr-code-management', element: <Navigate to="/dashboard/qr-studio/employees" replace /> },
      { path: 'tables', element: <Navigate to="/dashboard/locations" replace /> },
      { path: 'transactions', element: <Navigate to="/dashboard/tips/transactions" replace /> },
      { path: 'customer-feedback', element: <Navigate to="/dashboard/customers/feedback" replace /> },
      { path: 'support', lazy: routeLazy(() => import('./pages/business/BusinessSupportPage'), 'BusinessSupportPage') },
      { path: 'support/:ticketId', lazy: routeLazy(() => import('./pages/shared/SupportTicketDetailPage'), 'SupportTicketDetailPage') },
      { path: 'notifications', lazy: routeLazy(() => import('./pages/shared/NotificationInboxPage'), 'NotificationInboxPage') },
      { path: 'subscriptions', element: <Navigate to="/dashboard/billing/subscription" replace /> },
      { path: 'analytics', element: <Navigate to="/dashboard/tips/analytics" replace /> },
      { path: 'products', element: <Navigate to="/dashboard" replace /> },
      { path: 'subscription-billing', element: <Navigate to="/dashboard/billing/subscription" replace /> },
      { path: 'subscription-plans', element: <Navigate to="/pricing" replace /> },
        ],
      },
    ],
  },
  {
    path: '/platform-admin/login',
    Component: PlatformAdminLoginPage,
    errorElement: <ErrorBoundary />,
  },
  {
    // Approved platform-admin invitation (token in the URL fragment). Public; the API enforces it.
    path: '/platform-admin/accept-invitation',
    lazy: routeLazy(() => import('./pages/platform/PlatformAdminAcceptInvitationPage'), 'PlatformAdminAcceptInvitationPage'),
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/platform-admin/signup',
    element: <Navigate to="/platform-admin/login" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/platform-admin',
    lazy: async () => {
      const [, { PlatformAdminRoute }, { SuperAdminLayout }] = await Promise.all([
        import("@/styles/bundles/dashboard.css"),
        import('./components/PlatformAdminRoute'),
        import('./layouts/SuperAdminLayout'),
      ]);
      function PlatformAdminShell() {
        return (
          <PlatformAdminRoute>
            <SuperAdminLayout />
          </PlatformAdminRoute>
        );
      }
      return { Component: PlatformAdminShell };
    },
    errorElement: <ErrorBoundary />,
    children: [
      { path: 'dashboard', lazy: routeLazy(() => import('./components/AdminDashboard'), 'AdminDashboard') },
      { path: 'account-recovery', lazy: routeLazy(() => import('./pages/platform/AccountRecoveryQueuePage'), 'AccountRecoveryQueuePage') },
      { path: 'businesses/all', lazy: routeLazy(() => import('./pages/platform/PlatformAllBusinessesPage'), 'PlatformAllBusinessesPage') },
      { path: 'businesses/onboarding-verification', lazy: routeLazy(() => import('./pages/platform/BusinessVerificationPage'), 'BusinessOnboardingVerificationPage') },
      { path: 'businesses/kyc-verification', lazy: routeLazy(() => import('./pages/platform/BusinessVerificationPage'), 'BusinessKycVerificationPage') },
      { path: 'businesses/verification', element: <Navigate to="/platform-admin/businesses/kyc-verification" replace /> },
      { path: 'businesses/subscriptions', lazy: routeLazy(() => import('./pages/platform/PlatformBusinessSubscriptionsPage'), 'PlatformBusinessSubscriptionsPage') },
      { path: 'businesses/analytics', lazy: routeLazy(() => import('./pages/platform/PlatformBusinessAnalyticsPage'), 'PlatformBusinessAnalyticsPage') },
      { path: 'branding-orders/:orderId', lazy: routeLazy(() => import('./pages/platform/PlatformPhysicalQrOrderDetailPage'), 'PlatformPhysicalQrOrderDetailPage') },
      { path: 'branding-orders', lazy: routeLazy(() => import('./pages/platform/PlatformPhysicalQrOrdersPage'), 'PlatformPhysicalQrOrdersPage') },
      {
        path: 'businesses/branding-orders/:orderId',
        element: <LegacyPlatformBrandingOrderRedirect />,
      },
      { path: 'businesses/branding-orders', element: <Navigate to="/platform-admin/branding-orders" replace /> },
      { path: 'businesses/:id', lazy: routeLazy(() => import('./pages/platform/BusinessDetailPage'), 'BusinessDetailPage') },
      { path: 'businesses', element: <Navigate to="/platform-admin/businesses/onboarding-verification" replace /> },
      { path: 'revenue/transactions', lazy: routeLazy(() => import('./pages/platform/GlobalTransactionsPage'), 'GlobalTransactionsPage') },
      { path: 'revenue/failed-billing', lazy: routeLazy(() => import('./pages/platform/revenue/PlatformFailedBillingPage'), 'PlatformFailedBillingPage') },
      { path: 'revenue/failed-payments', lazy: routeLazy(() => import('./pages/platform/revenue/PlatformFailedPaymentsPage'), 'PlatformFailedPaymentsPage') },
      { path: 'revenue/successful-subscriptions', lazy: routeLazy(() => import('./pages/platform/revenue/PlatformSuccessfulSubscriptionsPage'), 'PlatformSuccessfulSubscriptionsPage') },
      { path: 'revenue/failed-subscriptions', lazy: routeLazy(() => import('./pages/platform/revenue/PlatformFailedSubscriptionsPage'), 'PlatformFailedSubscriptionsPage') },
      { path: 'revenue/refunds', lazy: routeLazy(() => import('./pages/platform/revenue/PlatformRefundsPage'), 'PlatformRefundsPage') },
      { path: 'revenue/disputes', lazy: routeLazy(() => import('./pages/platform/revenue/PlatformDisputesPage'), 'PlatformDisputesPage') },
      { path: 'revenue/payment-discrepancies', lazy: routeLazy(() => import('./pages/platform/revenue/PlatformPaymentDiscrepanciesPage'), 'PlatformPaymentDiscrepanciesPage') },
      {
        path: 'revenue/connect-payouts',
        element: <Navigate to="/platform-admin/revenue/scheduled-payout-operations" replace />,
      },
      { path: 'revenue/scheduled-payout-operations', lazy: routeLazy(() => import('./pages/platform/revenue/PlatformScheduledPayoutOperationsPage'), 'PlatformScheduledPayoutOperationsPage') },
      { path: 'users/management', lazy: routeLazy(() => import('./pages/platform/PlatformUserManagementPage'), 'PlatformUserManagementPage') },
      { path: 'users/staff', lazy: routeLazy(() => import('./pages/platform/users/PlatformStaffAccountsPage'), 'PlatformStaffAccountsPage') },
      { path: 'users/admins', lazy: routeLazy(() => import('./pages/platform/users/PlatformAdminsPage'), 'PlatformAdminsPage') },
      { path: 'users', element: <Navigate to="/platform-admin/users/management" replace /> },
      { path: 'communication/inbox', lazy: routeLazy(() => import('./pages/shared/NotificationInboxPage'), 'NotificationInboxPage') },
      { path: 'communication/notifications', lazy: routeLazy(() => import('./pages/platform/communication/PlatformCommunicationNotificationsPage'), 'PlatformCommunicationNotificationsPage') },
      { path: 'communication/broadcasts', lazy: routeLazy(() => import('./pages/platform/PlatformAnnouncementsPage'), 'PlatformAnnouncementsPage') },
      { path: 'reports/audit-logs', lazy: routeLazy(() => import('./pages/platform/AuditLogsPage'), 'AuditLogsPage') },
      { path: 'reports/security', lazy: routeLazy(() => import('./pages/platform/reports/PlatformSecurityReportsPage'), 'PlatformSecurityReportsPage') },
      { path: 'reports/usage', lazy: routeLazy(() => import('./pages/platform/reports/PlatformUsageReportsPage'), 'PlatformUsageReportsPage') },
      { path: 'reports/commercial', lazy: routeLazy(() => import('./pages/platform/reports/PlatformCommercialIntelligencePage'), 'PlatformCommercialIntelligencePage') },
      { path: 'reports/product-feedback', lazy: routeLazy(() => import('./pages/platform/reports/PlatformProductReviewsPage'), 'PlatformProductReviewsPage') },
      { path: 'system/health', lazy: routeLazy(() => import('./pages/platform/PlatformSystemHealthPage'), 'PlatformSystemHealthPage') },
      { path: 'system/settings', lazy: routeLazy(() => import('./pages/platform/PlatformSettingsPage'), 'PlatformSettingsPage') },
      { path: 'system/admins', lazy: routeLazy(() => import('./pages/platform/PlatformAdminTeamPage'), 'PlatformAdminTeamPage') },
      { path: 'system/legal-hold', lazy: routeLazy(() => import('./pages/platform/PlatformLegalHoldPage'), 'PlatformLegalHoldPage') },
      { path: 'support/:ticketId', lazy: routeLazy(() => import('./pages/shared/SupportTicketDetailPage'), 'SupportTicketDetailPage') },
      { path: 'transactions', element: <Navigate to="/platform-admin/revenue/transactions" replace /> },
      { path: 'logs', element: <Navigate to="/platform-admin/reports/audit-logs" replace /> },
      { path: 'settings', element: <Navigate to="/platform-admin/system/settings" replace /> },
      { path: 'notifications', element: <Navigate to="/platform-admin/communication/inbox" replace /> },
      { path: 'announcements', element: <Navigate to="/platform-admin/communication/broadcasts" replace /> },
      { index: true, element: <Navigate to="/platform-admin/dashboard" replace /> },
    ],
  },
  {
    path: '/admin',
    element: <Navigate to="/platform-admin/dashboard" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/admin/transactions',
    element: <Navigate to="/platform-admin/revenue/transactions" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/admin/verification',
    element: <Navigate to="/platform-admin/businesses/kyc-verification" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/admin/users',
    element: <Navigate to="/platform-admin/users/management" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/admin/subscriptions',
    element: <Navigate to="/platform-admin/businesses/subscriptions" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/admin/settings',
    element: <Navigate to="/platform-admin/system/settings" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/admin/notifications',
    element: <Navigate to="/platform-admin/communication/broadcasts" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/admin/activity',
    element: <Navigate to="/platform-admin/reports/audit-logs" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/dpa',
    element: <Navigate to="/avv" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/help',
    element: <Navigate to="/contact?intent=support" replace />,
    errorElement: <ErrorBoundary />,
  },
  /** Legacy standalone URL — how-it-works content lives on `/` (#how-it-works) and industry pages. */
  {
    path: '/how-it-works',
    element: <Navigate to="/#how-it-works" replace />,
    errorElement: <ErrorBoundary />,
  },
  // Internal design demos (placeholder copy) — development builds only, never reachable in production.
  ...(import.meta.env.DEV
    ? ([
        {
          path: '/hero-demo',
          lazy: routeLazyDefault(() => import('./pages/HeroSectionDemoPage')),
          errorElement: <ErrorBoundary />,
        },
        {
          path: '/hero-animation-demo',
          lazy: routeLazy(() => import('./pages/HeroAnimationDemoPage'), 'HeroAnimationDemoPage'),
          errorElement: <ErrorBoundary />,
        },
        {
          path: '/saas-3d-hero',
          lazy: routeLazyDefault(() => import('./pages/SaasDashboard3DHeroPage')),
          errorElement: <ErrorBoundary />,
        },
      ] satisfies RouteObject[])
    : []),
  // Customer Flow Pages
  {
    path: '/staff/:slug',
    lazy: routeLazy(() => import('./pages/customer/StaffLandingPage'), 'StaffLandingPage'),
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/qr/business/:businessId',
    Component: RedirectQrBusiness,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/qr/employee/:employeeId',
    Component: EmployeeQrEntryPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/qr/location/:locationId',
    lazy: routeLazy(() => import('./pages/customer/LocationQrLandingPage'), 'LocationQrLandingPage'),
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/qr/table/:tableId',
    lazy: routeLazy(() => import('./pages/customer/TableQrLandingPage'), 'TableQrLandingPage'),
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/qr-landing/:businessId?',
    // Eager: primary business/table QR team picker — cold scan must not suspend Outlet under HTML boot.
    Component: QRLandingPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/table/:qrSlug',
    Component: QRLandingPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/select-employee',
    element: <Navigate to="/" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/tip-amount',
    Component: TipAmountPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/payment',
    lazy: routeLazy(() => import('./pages/customer/PaymentPage'), 'PaymentPage'),
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/success',
    // Eager: RR `lazy` does not suspend Outlet — Stripe return must not leave #root empty.
    Component: SuccessPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/rating',
    // Eager: primary Stripe tip return — same white-screen class as former lazy `/`.
    Component: RatingPage,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/tip-complete',
    lazy: routeLazy(() => import('./pages/customer/TipCompletionPage'), 'TipCompletionPage'),
    errorElement: <ErrorBoundary />,
  },
  // Employee Dashboard Pages (staff only) — shared shell for walkthrough ribbon
  {
    path: '/employee',
    element: (
      <ProtectedRoute allowedRoles={['employee']}>
        <Outlet />
      </ProtectedRoute>
    ),
    errorElement: <ErrorBoundary />,
    children: [
      {
        lazy: employeeLayoutLazy,
        children: [
          { index: true, element: <Navigate to="/employee/dashboard" replace /> },
          { path: 'dashboard', lazy: routeLazy(() => import('./pages/employee/EmployeeDashboard'), 'EmployeeDashboard') },
          { path: 'tip-history', lazy: routeLazy(() => import('./pages/employee/EmployeeTipHistoryPage'), 'EmployeeTipHistoryPage') },
          { path: 'analytics', lazy: routeLazy(() => import('./pages/employee/EmployeeAnalyticsPage'), 'EmployeeAnalyticsPage') },
          { path: 'notifications', element: <Navigate to="/employee/tip-history" replace /> },
          { path: 'transactions', element: <Navigate to="/employee/tip-history" replace /> },
          { path: 'inbox', lazy: routeLazy(() => import('./pages/shared/NotificationInboxPage'), 'NotificationInboxPage') },
          { path: 'assignment', lazy: routeLazy(() => import('./pages/employee/EmployeeAssignmentPage'), 'EmployeeAssignmentPage') },
          { path: 'tip-goals', lazy: routeLazy(() => import('./pages/employee/EmployeeTipGoalsPage'), 'EmployeeTipGoalsPage') },
          { path: 'payouts', lazy: routeLazy(() => import('./pages/employee/EmployeePayoutsPage'), 'EmployeePayoutsPage') },
          {
            path: 'payments',
            children: [
              { index: true, element: <Navigate to="/employee/payments/connect" replace /> },
              { path: 'connect', lazy: routeLazy(() => import('./pages/employee/EmployeePaymentsConnectPage'), 'EmployeePaymentsConnectPage') },
              { path: 'history', lazy: routeLazy(() => import('./pages/employee/EmployeePayoutHistoryPage'), 'EmployeePayoutHistoryPage') },
              { path: 'disputes', lazy: routeLazy(() => import('./pages/disputes/ParticipantDisputesPages'), 'EmployeeDisputesPage') },
            ],
          },
          { path: 'settings', lazy: routeLazy(() => import('./pages/employee/EmployeeSettingsPage'), 'EmployeeSettingsPage') },
        ],
      },
    ],
  },
  {
    path: '/employee-dashboard',
    element: <Navigate to="/employee/dashboard" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/business/dashboard',
    element: <Navigate to="/dashboard" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/business/dashboard/staff-management',
    element: <Navigate to="/dashboard/team/employees" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/business/dashboard/qr-code-management',
    element: <Navigate to="/dashboard/qr-studio/employees" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/business/dashboard/locations',
    element: <Navigate to="/dashboard/locations" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/business/dashboard/tables',
    element: <Navigate to="/dashboard/locations" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/business/qr-management',
    element: <Navigate to="/dashboard/qr-studio/employees" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/business-dashboard',
    element: <Navigate to="/dashboard" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/business-dashboard/staff-management',
    element: <Navigate to="/dashboard/team/employees" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/business-dashboard/qr-code-management',
    element: <Navigate to="/dashboard/qr-studio/employees" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/business-dashboard/locations',
    element: <Navigate to="/dashboard/locations" replace />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/business-dashboard/tables',
    element: <Navigate to="/dashboard/locations" replace />,
    errorElement: <ErrorBoundary />,
  },
  // Public business team QR (Path B) — must stay below /business/dashboard* static routes
  {
    path: '/business/:businessSlug',
    Component: RedirectLegacyBusinessDirectory,
    errorElement: <ErrorBoundary />,
  },
  // Canonical public slug routes (must stay last so static paths win over params)
  {
    path: '/:businessSlug/:employeeSlug',
    lazy: routeLazy(() => import('./pages/customer/StaffTipByPublicPathPage'), 'StaffTipByPublicPathPage'),
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/:businessSlug',
    lazy: routeLazy(() => import('./pages/customer/BusinessStaffDirectoryPage'), 'BusinessStaffDirectoryPage'),
    errorElement: <ErrorBoundary />,
  },
    ],
  },
];

export const router = createBrowserRouter(routes);
