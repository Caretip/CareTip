import { useTranslation } from "react-i18next";
import { useRequireAuth } from "@/app/hooks/useRequireAuth";
import { NotificationInboxFeed } from "@/app/components/notifications/NotificationInboxFeed";

/**
 * Inbox for employee (/employee/inbox), business (/dashboard/notifications) and platform admin.
 * Layout and styling live in NotificationInboxFeed + notification-inbox.css (ct-inbox-*); the
 * legacy dashboard-inbox-page / inbox-feed-panel classes are no longer used.
 */
export function NotificationInboxPage() {
  const { t } = useTranslation();
  const { user, authStatus, authReady } = useRequireAuth();
  const isPlatformAdmin = user?.role === "platform_admin" || user?.role === "admin";
  const notificationsEnabled = authReady && authStatus === "authenticated" && Boolean(user);

  const pageTitle = isPlatformAdmin ? t("admin.sidebar.navNotifications") : t("notifications.inbox.title");
  const pageSubtitle = isPlatformAdmin ? t("notifications.inbox.subtitleAdmin") : t("notifications.inbox.subtitle");

  return (
    <div className="ct-inbox-page">
      <NotificationInboxFeed
        enabled={notificationsEnabled}
        isPlatformAdmin={isPlatformAdmin}
        navRole={user?.role}
        pageTitle={pageTitle}
        pageSubtitle={pageSubtitle}
      />
    </div>
  );
}
