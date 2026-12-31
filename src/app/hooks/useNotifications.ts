import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import {
  bulkNotificationsApi,
  fetchMyNotifications,
  fetchMyUnreadNotificationCount,
  deleteNotificationApi,
  markAllNotificationsReadApi,
  markNotificationReadApi,
  type InboxNotification,
  type NotificationBulkAction,
  type NotificationFolder,
} from "../lib/api";
import {
  localizeInboxNotification,
  localizeInboxNotifications,
} from "../lib/localizeInboxNotification";
import { isProtectedApiReady } from "../lib/authRestore";
import { isApiConnectivityError } from "../lib/errorMessages";
import { logClientError } from "../lib/clientLog";
import { useSocketInstance, useDeferSocketConnect } from "./useSocket";
import { trackNotificationRefetch } from "../lib/realtime/realtimeMetrics";
import {
  publishNotificationInboxPatch,
  subscribeNotificationInboxPatches,
} from "../lib/realtime/notificationInboxRealtime";
import { devSetHydrationPhase } from "../lib/dashboardDevDebug";
import {
  patchDefaultInboxSessionCache,
  peekInboxSessionCache,
  readInboxSessionCache,
  writeInboxSessionCache,
} from "../lib/notificationInboxCache";

function setUnreadIfChanged(
  setUnreadCount: Dispatch<SetStateAction<number>>,
  next: number,
): void {
  setUnreadCount((prev) => (prev === next ? prev : next));
}

export type NotificationListFilters = {
  kind?: "support" | "other";
  q?: string;
  supportStatus?: string;
  /** Email-style folder; omit for the inbox (shares the bell's list + cache). */
  folder?: Exclude<NotificationFolder, "inbox">;
  /**
   * Numbered pages: the cursor that starts the current page (omit for page 1). Part of the
   * filters so background refreshes reload this page instead of jumping back to page 1.
   */
  cursor?: string;
};

type NotificationFlags = { read?: boolean; archived?: boolean; starred?: boolean };

/** Does this notification belong in the given folder (undefined = inbox)? Mirrors the server's folderWhere. */
export function notificationInFolder(n: InboxNotification, folder: NotificationListFilters["folder"]): boolean {
  const archived = Boolean(n.archived);
  if (folder === "unread") return !n.read && !archived;
  if (folder === "starred") return Boolean(n.starred);
  if (folder === "archived") return archived;
  return !archived;
}

const ACTION_CHANGES: Record<Exclude<NotificationBulkAction, "delete">, NotificationFlags> = {
  read: { read: true },
  unread: { read: false },
  archive: { archived: true, read: true },
  unarchive: { archived: false },
  star: { starred: true },
  unstar: { starred: false },
};

function applyFlags(n: InboxNotification, changes: NotificationFlags, now: string): InboxNotification {
  const next = { ...n };
  if (changes.read !== undefined) {
    next.read = changes.read;
    next.readAt = changes.read ? (n.readAt ?? now) : null;
  }
  if (changes.archived !== undefined) next.archived = changes.archived;
  if (changes.starred !== undefined) next.starred = changes.starred;
  return next;
}

/** Counts toward the bell: unread and in the inbox. */
const countsAsUnread = (n: InboxNotification) => !n.read && !n.archived;

type UseNotificationsOptions = {
  /** Caller intends notifications when the user is signed in (role checks, etc.). */
  enabled: boolean;
  /** Fetch / keep list warm when true (panel open, inbox page). */
  loadList?: boolean;
  /** Server-side inbox filters (My Inbox page). */
  listFilters?: NotificationListFilters;
  /** Items per request / page (default 25; the inbox page shows 12 per page). */
  pageSize?: number;
};

export function useNotifications({
  enabled,
  loadList = false,
  listFilters,
  pageSize = 25,
}: UseNotificationsOptions) {
  const { t, i18n } = useTranslation();
  const uiLocale: "en" | "de" = i18n.resolvedLanguage?.toLowerCase().startsWith("de") ? "de" : "en";
  const apiReady = isProtectedApiReady();
  const active = enabled && apiReady;
  const socketReady = useDeferSocketConnect(active);
  // Interest only — do not subscribe to socket status (avoids Bell re-renders on connect).
  useSocketInstance(socketReady);
  // Page size is part of the cache key: a 12-item inbox page must not reuse the bell's 25-item cache.
  const filterKey = JSON.stringify({ ...(listFilters ?? {}), ...(pageSize !== 25 ? { pageSize } : {}) });
  const [unreadCount, setUnreadCount] = useState(() => {
    const cached = peekInboxSessionCache(filterKey) ?? readInboxSessionCache(filterKey);
    return cached?.unreadCount ?? 0;
  });
  const [items, setItems] = useState<InboxNotification[]>(() => {
    if (!loadList) return [];
    const cached = peekInboxSessionCache(filterKey) ?? readInboxSessionCache(filterKey);
    return cached?.items ?? [];
  });
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(() => {
    if (!loadList) return null;
    const cached = peekInboxSessionCache(filterKey) ?? readInboxSessionCache(filterKey);
    return cached?.nextCursor ?? null;
  });
  const loadedRef = useRef(
    loadList &&
      Boolean((peekInboxSessionCache(filterKey) ?? readInboxSessionCache(filterKey))?.items.length),
  );
  const prevLocaleRef = useRef(uiLocale);
  const itemsRef = useRef<InboxNotification[]>([]);
  const unreadCountRef = useRef(0);
  itemsRef.current = items;
  unreadCountRef.current = unreadCount;

  const refreshUnread = useCallback(async () => {
    if (!active) return;
    devSetHydrationPhase("notifications", "loading");
    try {
      trackNotificationRefetch();
      const { unreadCount: count } = await fetchMyUnreadNotificationCount();
      setUnreadIfChanged(setUnreadCount, count);
      devSetHydrationPhase("notifications", "ready");
    } catch (err) {
      if (!isApiConnectivityError(err)) {
        logClientError("useNotifications.refreshUnread", err);
      }
      devSetHydrationPhase("notifications", "error");
    }
  }, [active]);

  const loadNotifications = useCallback(
    async (opts?: {
      append?: boolean;
      cursor?: string | null;
      reset?: boolean;
      /** Background warm — never flash a loading skeleton. */
      quiet?: boolean;
    }) => {
      if (!active) return;
      const cachedInbox = peekInboxSessionCache(filterKey) ?? readInboxSessionCache(filterKey);
      const hasVisible = itemsRef.current.length > 0;
      const useCachedFirst =
        !opts?.append && !opts?.cursor && cachedInbox !== null && !hasVisible;

      if (useCachedFirst && cachedInbox) {
        setItems(localizeInboxNotifications(cachedInbox.items, t, i18n.language));
        setUnreadIfChanged(setUnreadCount, cachedInbox.unreadCount);
        setNextCursor(cachedInbox.nextCursor);
        setLoading(false);
        setListError(null);
        loadedRef.current = true;
      } else if (!opts?.quiet && (!hasVisible || opts?.append)) {
        setLoading(true);
      }

      try {
        const res = await fetchMyNotifications({
          limit: pageSize,
          cursor: opts?.cursor ?? listFilters?.cursor ?? undefined,
          kind: listFilters?.kind,
          q: listFilters?.q,
          supportStatus: listFilters?.supportStatus,
          locale: uiLocale,
          folder: listFilters?.folder,
        });
        setUnreadIfChanged(setUnreadCount, res.unreadCount);
        setNextCursor(res.nextCursor);
        const nextItems = localizeInboxNotifications(res.items, t, i18n.language);
        setItems((prev) =>
          opts?.append && !opts?.reset ? [...prev, ...nextItems] : nextItems,
        );
        setListError(null);
        if (!opts?.append && !opts?.cursor && !listFilters?.cursor) {
          writeInboxSessionCache(filterKey, {
            items: res.items,
            unreadCount: res.unreadCount,
            nextCursor: res.nextCursor,
          });
        }
        loadedRef.current = true;
      } catch (err) {
        if (!isApiConnectivityError(err)) {
          logClientError("useNotifications.load", err);
        }
        const message =
          err instanceof Error && err.message.trim()
            ? err.message
            : t("notifications.inbox.loadError");
        setListError(message);
      } finally {
        setLoading(false);
      }
    },
    [active, filterKey, listFilters?.kind, listFilters?.q, listFilters?.supportStatus, listFilters?.folder, listFilters?.cursor, pageSize, uiLocale, t, i18n.language],
  );

  const loadNotificationsRef = useRef(loadNotifications);
  loadNotificationsRef.current = loadNotifications;
  const folderRef = useRef(listFilters?.folder);
  folderRef.current = listFilters?.folder;
  const pageCursorRef = useRef(listFilters?.cursor);
  pageCursorRef.current = listFilters?.cursor;

  const markRead = useCallback(
    async (id: string) => {
      const snapshotItems = itemsRef.current;
      const snapshotUnread = unreadCountRef.current;
      const target = snapshotItems.find((n) => n.id === id);
      if (target?.read) return;

      const readAt = new Date().toISOString();
      const wasUnread = target ? !target.read : snapshotUnread > 0;
      const nextUnread = wasUnread ? Math.max(0, snapshotUnread - 1) : snapshotUnread;

      publishNotificationInboxPatch({ type: "read", id, unreadCount: nextUnread, readAt });
      patchDefaultInboxSessionCache((cache) => ({
        ...cache,
        unreadCount: nextUnread,
        items: cache.items.map((n) =>
          n.id === id ? { ...n, read: true, readAt } : n,
        ),
      }));

      try {
        const res = await markNotificationReadApi(id, uiLocale);
        setUnreadIfChanged(setUnreadCount, res.unreadCount);
        const localized = localizeInboxNotification(res.notification, t, i18n.language);
        setItems((prev) =>
          prev.map((n) =>
            n.id === id ? { ...localized, read: true, readAt: res.notification.readAt } : n,
          ),
        );
        publishNotificationInboxPatch({
          type: "unread_count",
          unreadCount: res.unreadCount,
        });
      } catch (err) {
        logClientError("useNotifications.markRead", err);
        if (target) {
          publishNotificationInboxPatch({
            type: "restore",
            notification: target,
            unreadCount: snapshotUnread,
          });
        } else {
          publishNotificationInboxPatch({
            type: "unread_count",
            unreadCount: snapshotUnread,
          });
        }
      }
    },
    [uiLocale, t, i18n.language],
  );

  const markAllRead = useCallback(async () => {
    const snapshotItems = itemsRef.current;
    const snapshotUnread = unreadCountRef.current;
    if (snapshotUnread === 0 && snapshotItems.every((n) => n.read)) return;

    const readAt = new Date().toISOString();
    publishNotificationInboxPatch({ type: "read_all", unreadCount: 0, readAt });
    patchDefaultInboxSessionCache((cache) => ({
      ...cache,
      unreadCount: 0,
      items: cache.items.map((n) => ({
        ...n,
        read: true,
        readAt: n.readAt ?? readAt,
      })),
    }));

    try {
      const res = await markAllNotificationsReadApi();
      setUnreadIfChanged(setUnreadCount, res.unreadCount);
      publishNotificationInboxPatch({
        type: "unread_count",
        unreadCount: res.unreadCount,
      });
    } catch (err) {
      logClientError("useNotifications.markAllRead", err);
      publishNotificationInboxPatch({
        type: "snapshot",
        items: snapshotItems,
        unreadCount: snapshotUnread,
      });
    }
  }, []);

  const deleteNotification = useCallback(async (id: string) => {
    const snapshotItems = itemsRef.current;
    const snapshotUnread = unreadCountRef.current;
    const target = snapshotItems.find((n) => n.id === id);
    const nextUnread = Math.max(
      0,
      snapshotUnread - (target && !target.read ? 1 : 0),
    );

    publishNotificationInboxPatch({ type: "deleted", id, unreadCount: nextUnread });
    patchDefaultInboxSessionCache((cache) => ({
      ...cache,
      unreadCount: nextUnread,
      items: cache.items.filter((n) => n.id !== id),
    }));

    try {
      const res = await deleteNotificationApi(id);
      setUnreadIfChanged(setUnreadCount, res.unreadCount);
      publishNotificationInboxPatch({
        type: "unread_count",
        unreadCount: res.unreadCount,
      });
    } catch (err) {
      logClientError("useNotifications.deleteNotification", err);
      if (target) {
        publishNotificationInboxPatch({
          type: "restore",
          notification: target,
          unreadCount: snapshotUnread,
        });
      } else {
        publishNotificationInboxPatch({
          type: "unread_count",
          unreadCount: snapshotUnread,
        });
      }
    }
  }, []);

  /**
   * Email-style actions (read, unread, archive, unarchive, star, unstar, delete) on one or many
   * notifications. Optimistic across every open list (bell + inbox folders); the server's unread
   * count wins when it answers; on failure the items are restored and lists resync.
   */
  const applyAction = useCallback(async (ids: string[], action: NotificationBulkAction) => {
    if (ids.length === 0) return true;
    const idSet = new Set(ids);
    const snapshotUnread = unreadCountRef.current;
    const targets = itemsRef.current.filter((n) => idSet.has(n.id));
    const now = new Date().toISOString();

    let nextUnread = snapshotUnread;
    if (action === "delete") {
      nextUnread -= targets.filter(countsAsUnread).length;
      for (const id of ids) publishNotificationInboxPatch({ type: "deleted", id, unreadCount: Math.max(0, nextUnread) });
      patchDefaultInboxSessionCache((cache) => ({
        ...cache,
        unreadCount: Math.max(0, nextUnread),
        items: cache.items.filter((n) => !idSet.has(n.id)),
      }));
    } else {
      const changes = ACTION_CHANGES[action];
      for (const n of targets) {
        nextUnread += (countsAsUnread(applyFlags(n, changes, now)) ? 1 : 0) - (countsAsUnread(n) ? 1 : 0);
      }
      nextUnread = Math.max(0, nextUnread);
      publishNotificationInboxPatch({ type: "updated", ids, changes, unreadCount: nextUnread });
      patchDefaultInboxSessionCache((cache) => ({
        ...cache,
        unreadCount: nextUnread,
        items: cache.items
          .map((n) => (idSet.has(n.id) ? applyFlags(n, changes, now) : n))
          .filter((n) => notificationInFolder(n, undefined)),
      }));
    }

    try {
      const res = await bulkNotificationsApi(ids, action);
      setUnreadIfChanged(setUnreadCount, res.unreadCount);
      publishNotificationInboxPatch({ type: "unread_count", unreadCount: res.unreadCount });
      return true;
    } catch (err) {
      logClientError("useNotifications.applyAction", err);
      for (const n of targets) {
        publishNotificationInboxPatch({ type: "restore", notification: n, unreadCount: snapshotUnread });
      }
      publishNotificationInboxPatch({ type: "unread_count", unreadCount: snapshotUnread });
      publishNotificationInboxPatch({ type: "sync_request" });
      return false;
    }
  }, []);

  useEffect(() => {
    if (!active) {
      setUnreadCount(0);
      setItems([]);
      setListError(null);
      loadedRef.current = false;
      devSetHydrationPhase("notifications", "idle");
      return;
    }
    /* Fast badge — list fetch also returns unreadCount when it lands. */
    void refreshUnread();
  }, [active, refreshUnread]);

  /* Phase 1: closed bell — unread badge only; do not hydrate list into Bell state. */
  useEffect(() => {
    if (!active || loadList) return;
    const cached = peekInboxSessionCache(filterKey) ?? readInboxSessionCache(filterKey);
    if (cached) {
      setUnreadIfChanged(setUnreadCount, cached.unreadCount);
    }
  }, [active, loadList, filterKey]);

  useEffect(() => {
    if (!active || !loadList) return;
    const cachedInbox = peekInboxSessionCache(filterKey) ?? readInboxSessionCache(filterKey);
    if (cachedInbox) {
      setItems(localizeInboxNotifications(cachedInbox.items, t, i18n.language));
      setUnreadIfChanged(setUnreadCount, cachedInbox.unreadCount);
      setNextCursor(cachedInbox.nextCursor);
      loadedRef.current = true;
    }
    /* Keep any already-warmed list visible — never clear-to-empty on open. */
    void loadNotifications({ reset: true, quiet: itemsRef.current.length > 0 || Boolean(cachedInbox) });
  }, [active, loadList, loadNotifications, filterKey, t, i18n.language]);

  useEffect(() => {
    if (!active) return;

    return subscribeNotificationInboxPatches((patch) => {
      if (patch.type === "unread_count") {
        setUnreadIfChanged(setUnreadCount, patch.unreadCount);
        return;
      }
      if (patch.type === "read") {
        setUnreadIfChanged(setUnreadCount, patch.unreadCount);
        if (!loadList) return;
        setItems((prev) =>
          prev.map((n) =>
            n.id === patch.id ? { ...n, read: true, readAt: patch.readAt } : n,
          ),
        );
        return;
      }
      if (patch.type === "read_all") {
        setUnreadIfChanged(setUnreadCount, patch.unreadCount);
        if (!loadList) return;
        setItems((prev) =>
          prev.map((n) => ({
            ...n,
            read: true,
            readAt: n.readAt ?? patch.readAt,
          })),
        );
        return;
      }
      if (patch.type === "deleted") {
        setUnreadIfChanged(setUnreadCount, patch.unreadCount);
        if (!loadList) return;
        setItems((prev) => prev.filter((n) => n.id !== patch.id));
        return;
      }
      if (patch.type === "updated") {
        setUnreadIfChanged(setUnreadCount, patch.unreadCount);
        if (!loadList) return;
        const folder = folderRef.current;
        const ids = new Set(patch.ids);
        const now = new Date().toISOString();
        // Read presence from the ref: state updaters run lazily, so a flag set inside one is not ready here.
        const present = new Set(itemsRef.current.map((n) => n.id));
        const missing = patch.ids.some((id) => !present.has(id));
        setItems((prev) =>
          prev
            .map((n) => (ids.has(n.id) ? applyFlags(n, patch.changes, now) : n))
            .filter((n) => !ids.has(n.id) || notificationInFolder(n, folder)),
        );
        // An item may have just joined this folder (e.g. unarchived while the inbox is open).
        const mayJoin =
          patch.changes.archived === false || patch.changes.read === false || patch.changes.starred === true;
        if (mayJoin && missing && loadedRef.current) {
          void loadNotificationsRef.current({ reset: true, quiet: true });
        }
        return;
      }
      if (patch.type === "restore") {
        setUnreadIfChanged(setUnreadCount, patch.unreadCount);
        if (!loadList) return;
        setItems((prev) => {
          const localized = localizeInboxNotification(patch.notification, t, i18n.language);
          const idx = prev.findIndex((n) => n.id === localized.id);
          if (idx === -1) return [localized, ...prev].slice(0, 50);
          const next = [...prev];
          next[idx] = localized;
          return next;
        });
        return;
      }
      if (patch.type === "snapshot") {
        setUnreadIfChanged(setUnreadCount, patch.unreadCount);
        if (!loadList) return;
        setItems(localizeInboxNotifications(patch.items, t, i18n.language));
        return;
      }
      if (patch.type === "created") {
        if (typeof patch.unreadCount === "number") {
          setUnreadIfChanged(setUnreadCount, patch.unreadCount);
        }
        if (!loadList) return;
        // New items belong at the top of page 1 of the folders they match (never Starred / Archived).
        if (pageCursorRef.current || !notificationInFolder(patch.notification, folderRef.current)) return;
        const localized = localizeInboxNotification(patch.notification, t, i18n.language);
        setItems((prev) => {
          if (prev.some((n) => n.id === localized.id)) return prev;
          return [localized, ...prev].slice(0, 50);
        });
        return;
      }
      if (patch.type === "sync_request" && loadList && loadedRef.current) {
        void loadNotificationsRef.current({ reset: true, quiet: true });
      }
    });
  }, [active, loadList, t, i18n.language]);

  useEffect(() => {
    if (!active) return;
    setItems((prev) => (prev.length ? localizeInboxNotifications(prev, t, i18n.language) : prev));
  }, [active, i18n.language, t]);

  useEffect(() => {
    if (!active || !loadedRef.current) {
      prevLocaleRef.current = uiLocale;
      return;
    }
    if (prevLocaleRef.current === uiLocale) return;
    prevLocaleRef.current = uiLocale;
    void loadNotifications({ reset: true, quiet: true });
  }, [active, uiLocale, loadNotifications]);

  return {
    unreadCount,
    items,
    loading,
    listError,
    nextCursor,
    connected: false,
    refreshUnread,
    loadNotifications,
    markRead,
    markAllRead,
    deleteNotification,
    applyAction,
  };
}
