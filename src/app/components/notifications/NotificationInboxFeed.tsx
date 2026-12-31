import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  CheckCheck,
  ListChecks,
  ChevronLeft,
  ChevronRight,
  Inbox,
  Mail,
  MailOpen,
  Search,
  Star,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router";
import { InlineSpinner, NotificationInboxListSkeleton } from "@/app/components/dashboard/DashboardSectionLoading";
import { useNotifications, type NotificationListFilters } from "@/app/hooks/useNotifications";
import type { InboxNotification, NotificationBulkAction, NotificationFolder, SupportTicketStatus } from "@/app/lib/api";
import { getNotificationIconStyle } from "@/app/lib/notificationInboxUi";
import {
  formatNotificationRelativeTime,
  getNotificationCategory,
  inboxNotificationActionLabel,
  inboxNotificationCategoryLabel,
  inboxNotificationHasOpenAction,
  resolveInboxNotificationDestination,
} from "@/app/lib/notificationNavigation";
import { SupportStatusBadge } from "@/app/components/support/supportTicketUi";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/app/components/ui/alert-dialog";
import { Button } from "@/app/components/ui/button";
import { cn } from "@/lib/utils";

type NavOpts = { role?: string; isPlatformAdmin?: boolean };

const FOLDERS: readonly NotificationFolder[] = ["inbox", "unread", "starred", "archived"];
const SEARCH_DEBOUNCE_MS = 350;
/** Notifications per page (owner: 10–15 per view). */
const PAGE_SIZE = 12;
/** Touch long-press that enters selection mode on phones. */
const LONG_PRESS_MS = 450;

function parseFolder(raw: string | null): NotificationFolder {
  return raw === "unread" || raw === "starred" || raw === "archived" ? raw : "inbox";
}

function ticketStatusOf(n: InboxNotification): SupportTicketStatus | null {
  const s = n.metadata?.status;
  return typeof s === "string" && ["OPEN", "PENDING", "RESOLVED", "CLOSED"].includes(s)
    ? (s as SupportTicketStatus)
    : null;
}

/** Email-style list time: clock time today, short date before. */
function formatListTime(iso: string, lang: string): string {
  const d = new Date(iso);
  const now = new Date();
  try {
    if (d.toDateString() === now.toDateString()) {
      return new Intl.DateTimeFormat(lang, { hour: "2-digit", minute: "2-digit" }).format(d);
    }
    return new Intl.DateTimeFormat(lang, {
      day: "numeric",
      month: "short",
      ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
    }).format(d);
  } catch {
    return iso.slice(0, 10);
  }
}

/** Message header date: compact, e.g. "31 Dec 2026, 06:36". The full form is the tooltip. */
function formatMessageDate(iso: string, lang: string): string {
  try {
    return new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function formatFull(iso: string, lang: string): string {
  try {
    return new Intl.DateTimeFormat(lang, { dateStyle: "full", timeStyle: "short" }).format(new Date(iso));
  } catch {
    return iso;
  }
}

/** Small square icon button with a tooltip label (bulk bar, message bar). */
function IconAction({
  icon: Icon,
  label,
  onClick,
  danger,
  on,
  pressed,
}: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  danger?: boolean;
  on?: boolean;
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      className={cn("ct-mail-iconbtn", danger && "ct-mail-iconbtn--danger", on && "ct-mail-iconbtn--on")}
      onClick={onClick}
      aria-label={label}
      aria-pressed={pressed}
      title={label}
    >
      <Icon className="h-[1.125rem] w-[1.125rem]" aria-hidden />
    </button>
  );
}

export type NotificationInboxFeedProps = {
  enabled: boolean;
  isPlatformAdmin: boolean;
  navRole?: string;
  listFilters?: NotificationListFilters;
  pageTitle: string;
  pageSubtitle: string;
  /** Kept for API compatibility. */
  flushSurface?: boolean;
};

/**
 * Inbox — email-style, after the user's template, without a sidebar (2026-12-31).
 * One full-width card: title + Mark all read, folder tabs, toolbar (select all, bulk symbols,
 * search), one row per notification (checkbox · star · archive · category · subject · time;
 * unread in bold), numbered pages with ‹ ›. A message opens full width in place of the list
 * (?message=<id>) with its actions as symbols in the top bar and ‹ › to the previous / next one.
 */
export function NotificationInboxFeed({ enabled, isPlatformAdmin, navRole, listFilters, pageTitle }: NotificationInboxFeedProps) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const navOpts: NavOpts = { role: navRole, isPlatformAdmin };

  const folder = parseFolder(searchParams.get("folder"));
  const messageId = searchParams.get("message");

  const [searchInput, setSearchInput] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  /** Selection mode (header button, or long-press on touch): rows show checkboxes only while it is on. */
  const [selecting, setSelecting] = useState(false);
  const lastPointerTouch = useRef(false);
  const longPressTimer = useRef<number | undefined>(undefined);
  const longPressOrigin = useRef<{ x: number; y: number } | null>(null);
  const longPressFired = useRef(false);
  const tabsRef = useRef<HTMLElement>(null);
  const [tabsOverflowEnd, setTabsOverflowEnd] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null);
  /** Cursor that starts each visited page; index 0 = page 1. */
  const [pageCursors, setPageCursors] = useState<(string | undefined)[]>([undefined]);
  const [page, setPage] = useState(0);
  const openedFromListRef = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const messageHeadingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (searchInput === appliedSearch) return;
    const id = window.setTimeout(() => setAppliedSearch(searchInput), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [searchInput, appliedSearch]);

  // A new folder or search starts again at page 1 with a clean selection.
  useEffect(() => {
    setPage(0);
    setPageCursors([undefined]);
    setSelected(new Set());
    setSelecting(false);
  }, [folder, appliedSearch]);

  // Escape leaves selection mode.
  useEffect(() => {
    if (!selecting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelecting(false);
        setSelected(new Set());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selecting]);

  useEffect(() => () => window.clearTimeout(longPressTimer.current), []);

  /* Tabs: show a fade only while more tabs are hidden to the right; keep the active tab in view. */
  const updateTabsOverflow = useCallback(() => {
    const el = tabsRef.current;
    if (!el) return;
    setTabsOverflowEnd(el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
  }, []);

  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const active = el.querySelector<HTMLElement>('[aria-current="page"]');
    if (active) {
      const left = active.offsetLeft - 12;
      const right = active.offsetLeft + active.offsetWidth + 12 - el.clientWidth;
      if (left < el.scrollLeft) el.scrollLeft = Math.max(0, left);
      else if (right > el.scrollLeft) el.scrollLeft = right;
    }
    updateTabsOverflow();
    // Re-measure when the strip or any tab changes size (web font arriving, counts, language).
    const ro = new ResizeObserver(updateTabsOverflow);
    ro.observe(el);
    for (const tab of Array.from(el.children)) ro.observe(tab);
    let alive = true;
    void document.fonts?.ready.then(() => {
      if (alive) updateTabsOverflow();
    });
    return () => {
      alive = false;
      ro.disconnect();
    };
  }, [folder, updateTabsOverflow]);

  const mergedFilters = useMemo((): NotificationListFilters | undefined => {
    const base: NotificationListFilters = { ...listFilters };
    if (appliedSearch.trim()) base.q = appliedSearch.trim();
    if (folder !== "inbox") base.folder = folder;
    const cursor = pageCursors[page];
    if (cursor) base.cursor = cursor;
    return Object.keys(base).length ? base : undefined;
  }, [listFilters, appliedSearch, folder, pageCursors, page]);

  const { unreadCount, items, loading, listError, nextCursor, loadNotifications, markRead, markAllRead, applyAction } =
    useNotifications({ enabled, loadList: true, listFilters: mergedFilters, pageSize: PAGE_SIZE });

  const list = useMemo(() => items ?? [], [items]);
  const messageIndex = messageId ? list.findIndex((n) => n.id === messageId) : -1;
  const message = messageIndex >= 0 ? list[messageIndex] : null;

  // Drop selected ids that left the list (archived elsewhere, deleted, other page).
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const present = new Set(list.map((n) => n.id));
      const next = new Set([...prev].filter((id) => present.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [list]);

  // Opening a message marks it read and puts focus on its subject.
  useEffect(() => {
    if (!message) return;
    if (!message.read) void markRead(message.id);
    window.scrollTo({ top: 0 });
    messageHeadingRef.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per opened message
  }, [message?.id]);

  const setFolder = (next: NotificationFolder) => {
    const params = new URLSearchParams(searchParams);
    if (next === "inbox") params.delete("folder");
    else params.set("folder", next);
    params.delete("message");
    setSearchParams(params, { replace: true });
  };

  const openMessage = (id: string, viaList = true) => {
    const params = new URLSearchParams(searchParams);
    params.set("message", id);
    if (viaList) {
      openedFromListRef.current = true;
      setSearchParams(params);
    } else {
      // ‹ › between messages: replace, so Back still returns to the list in one step.
      setSearchParams(params, { replace: true });
    }
  };

  const closeMessage = () => {
    if (openedFromListRef.current) {
      openedFromListRef.current = false;
      navigate(-1);
      return;
    }
    const params = new URLSearchParams(searchParams);
    params.delete("message");
    setSearchParams(params, { replace: true });
  };

  const goToPage = (index: number) => {
    if (index < 0 || index >= pageCursors.length) return;
    setSelected(new Set());
    setSelecting(false);
    setPage(index);
    window.scrollTo({ top: 0 });
  };

  const goNextPage = () => {
    if (!nextCursor) return;
    setPageCursors((prev) => {
      const next = prev.slice(0, page + 1);
      next.push(nextCursor);
      return next;
    });
    setSelected(new Set());
    setSelecting(false);
    setPage((p) => p + 1);
    window.scrollTo({ top: 0 });
  };

  const run = async (ids: string[], action: NotificationBulkAction) => {
    if (ids.length === 0) return;
    const ok = await applyAction(ids, action);
    if (!ok) {
      toast.error(t("notifications.mail.actionFailed"));
      return;
    }
    if (action === "archive") {
      toast.success(t("notifications.mail.toastArchived", { count: ids.length }), {
        action: { label: t("notifications.mail.undo"), onClick: () => void applyAction(ids, "unarchive") },
      });
    } else if (action === "unarchive") {
      toast.success(t("notifications.mail.toastUnarchived", { count: ids.length }));
    } else if (action === "delete") {
      toast.success(t("notifications.mail.toastDeleted", { count: ids.length }));
    }
  };

  const runOnMessage = async (n: InboxNotification, action: NotificationBulkAction) => {
    // Return to the list first when the action takes the message out of view (or out of this folder).
    const leaves =
      action === "archive" ||
      action === "unarchive" ||
      action === "delete" ||
      action === "unread" ||
      (action === "unstar" && folder === "starred");
    if (leaves) closeMessage();
    await run([n.id], action);
  };

  const selectedIds = [...selected];
  const allSelected = list.length > 0 && selected.size === list.length;
  const someSelected = selected.size > 0 && !allSelected;
  const selectedItems = list.filter((n) => selected.has(n.id));
  const anyUnreadSelected = selectedItems.some((n) => !n.read);
  const anyStarredSelected = selectedItems.some((n) => n.starred);

  const isInitialLoad = loading && list.length === 0 && !listError;
  const isRefreshing = loading && list.length > 0;
  const searching = appliedSearch.trim().length > 0;
  const folderLabel = (f: NotificationFolder) => t(`notifications.mail.folders.${f}`);
  const title = isPlatformAdmin ? pageTitle : t("notifications.inbox.badge");
  const pageCount = pageCursors.length + (nextCursor && page === pageCursors.length - 1 ? 1 : 0);
  const showPager = page > 0 || Boolean(nextCursor);

  /* —— Opened message: full width, actions as symbols in the top bar —— */
  const renderMessage = (n: InboxNotification) => {
    const category = getNotificationCategory(n);
    const style = getNotificationIconStyle(n);
    const Icon = style.icon;
    const actionLabel = inboxNotificationActionLabel(n, navOpts, t);
    const hasAction = inboxNotificationHasOpenAction(n, navOpts) && Boolean(actionLabel);
    const status = ticketStatusOf(n);
    const dest = resolveInboxNotificationDestination(n, navOpts);
    const prev = messageIndex > 0 ? list[messageIndex - 1] : null;
    const next = messageIndex < list.length - 1 ? list[messageIndex + 1] : null;

    return (
      <div className="ct-mail-message">
        <div className="ct-mail-message__bar">
          <IconAction icon={ArrowLeft} label={t("notifications.mail.back")} onClick={closeMessage} />
          <div className="ct-mail-message__tools" role="toolbar" aria-label={t("notifications.mail.actionsLabel")}>
            {n.archived ? (
              <IconAction icon={ArchiveRestore} label={t("notifications.mail.unarchive")} onClick={() => void runOnMessage(n, "unarchive")} />
            ) : (
              <IconAction icon={Archive} label={t("notifications.mail.archive")} onClick={() => void runOnMessage(n, "archive")} />
            )}
            <IconAction icon={Mail} label={t("notifications.mail.markUnread")} onClick={() => void runOnMessage(n, "unread")} />
            <IconAction
              icon={Star}
              label={n.starred ? t("notifications.mail.unstar") : t("notifications.mail.star")}
              onClick={() => void runOnMessage(n, n.starred ? "unstar" : "star")}
              on={Boolean(n.starred)}
              pressed={Boolean(n.starred)}
            />
            <IconAction icon={Trash2} label={t("notifications.inbox.delete")} onClick={() => setConfirmDelete([n.id])} danger />
          </div>
          <div className="ct-mail-message__nav">
            <span className="ct-mail-message__position">
              {t("notifications.mail.position", { index: messageIndex + 1, total: list.length })}
            </span>
            <button
              type="button"
              className="ct-mail-iconbtn"
              disabled={!prev}
              onClick={() => prev && openMessage(prev.id, false)}
              aria-label={t("notifications.mail.prevMessage")}
              title={t("notifications.mail.prevMessage")}
            >
              <ChevronLeft className="h-5 w-5" aria-hidden />
            </button>
            <button
              type="button"
              className="ct-mail-iconbtn"
              disabled={!next}
              onClick={() => next && openMessage(next.id, false)}
              aria-label={t("notifications.mail.nextMessage")}
              title={t("notifications.mail.nextMessage")}
            >
              <ChevronRight className="h-5 w-5" aria-hidden />
            </button>
          </div>
        </div>

        {/* One left edge for subject, sender row, body and action; a readable column width
            keeps the date next to the sender instead of stranded at the far edge. */}
        <article className="ct-mail-message__article" aria-labelledby="mail-message-subject">
          <header className="ct-mail-message__head">
            <div className="ct-mail-message__subject-row">
              <h2 id="mail-message-subject" ref={messageHeadingRef} tabIndex={-1} className="ct-mail-message__subject">
                {n.title}
              </h2>
              <span className="ct-mail-message__chip">{inboxNotificationCategoryLabel(category, t)}</span>
            </div>
            <div className="ct-mail-message__sender">
              <span className={cn("ct-mail-message__icon", style.bgClass)} aria-hidden>
                <Icon className={cn("h-[1.125rem] w-[1.125rem]", style.iconClass)} />
              </span>
              <p className="ct-mail-message__from">
                <span className="ct-mail-message__name">CareTip</span>
                <span className="ct-mail-message__via">
                  {t("notifications.mail.via", { category: inboxNotificationCategoryLabel(category, t) })}
                </span>
                {status ? <SupportStatusBadge status={status} /> : null}
              </p>
              <time className="ct-mail-message__date" dateTime={n.createdAt} title={formatFull(n.createdAt, i18n.language)}>
                {formatMessageDate(n.createdAt, i18n.language)}
                <span className="ct-mail-message__ago"> ({formatNotificationRelativeTime(n.createdAt, i18n.language, t)})</span>
              </time>
            </div>
          </header>

          <div className="ct-mail-message__body">
            {n.message ? (
              <p className="ct-mail-message__text">{n.message}</p>
            ) : (
              <p className="ct-mail-message__text ct-mail-message__text--empty">{t("notifications.inbox.noMessage")}</p>
            )}
            {hasAction ? (
              <Button type="button" className="ct-mail-btn ct-mail-message__cta" onClick={() => dest && navigate(dest)}>
                {actionLabel}
                <ChevronRight className="h-4 w-4" aria-hidden />
              </Button>
            ) : null}
          </div>
        </article>
      </div>
    );
  };

  /* —— List —— */
  const emptyCopy =
    folder === "starred"
      ? { title: t("notifications.mail.emptyStarredTitle"), body: t("notifications.mail.emptyStarredBody"), icon: Star }
      : folder === "archived"
        ? { title: t("notifications.mail.emptyArchivedTitle"), body: t("notifications.mail.emptyArchivedBody"), icon: Archive }
        : folder === "unread"
          ? { title: t("notifications.inbox.allCaughtUp"), body: t("notifications.mail.emptyUnreadBody"), icon: MailOpen }
          : { title: t("notifications.inbox.emptyTitle"), body: t("notifications.inbox.emptyBody"), icon: Inbox };

  /* —— Selection mode: same on every screen size —— */

  const toggleSelected = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const exitSelection = () => {
    setSelecting(false);
    setSelected(new Set());
  };

  const runBulk = async (action: NotificationBulkAction) => {
    const ids = selectedIds;
    exitSelection();
    await run(ids, action);
  };

  /** Long-press (touch) on a row enters selection mode with that row selected, like a mail app. */
  const startLongPress = (e: React.PointerEvent, id: string) => {
    lastPointerTouch.current = e.pointerType !== "mouse";
    if (e.pointerType === "mouse") return;
    longPressOrigin.current = { x: e.clientX, y: e.clientY };
    window.clearTimeout(longPressTimer.current);
    longPressTimer.current = window.setTimeout(() => {
      longPressFired.current = true;
      setSelecting(true);
      setSelected((prev) => new Set(prev).add(id));
      try {
        navigator.vibrate?.(12);
      } catch {
        /* vibration is optional */
      }
    }, LONG_PRESS_MS);
  };
  const moveLongPress = (e: React.PointerEvent) => {
    const o = longPressOrigin.current;
    if (o && Math.hypot(e.clientX - o.x, e.clientY - o.y) > 10) cancelLongPress();
  };
  const cancelLongPress = () => {
    window.clearTimeout(longPressTimer.current);
    longPressOrigin.current = null;
  };

  const onRowClick = (id: string) => {
    if (longPressFired.current) {
      longPressFired.current = false; // the click that ends a long-press must not open or toggle
      return;
    }
    if (selecting) toggleSelected(id);
    else openMessage(id);
  };

  const bulkActions = (
    <>
      {folder === "archived" ? (
        <IconAction icon={ArchiveRestore} label={t("notifications.mail.unarchive")} onClick={() => void runBulk("unarchive")} />
      ) : (
        <IconAction icon={Archive} label={t("notifications.mail.archive")} onClick={() => void runBulk("archive")} />
      )}
      {anyUnreadSelected ? (
        <IconAction icon={MailOpen} label={t("notifications.mail.markRead")} onClick={() => void runBulk("read")} />
      ) : (
        <IconAction icon={Mail} label={t("notifications.mail.markUnread")} onClick={() => void runBulk("unread")} />
      )}
      <IconAction
        icon={Star}
        label={anyStarredSelected ? t("notifications.mail.unstar") : t("notifications.mail.star")}
        onClick={() => void runBulk(anyStarredSelected ? "unstar" : "star")}
      />
      <IconAction icon={Trash2} label={t("notifications.inbox.delete")} onClick={() => setConfirmDelete(selectedIds)} danger />
    </>
  );

  const selectAllBox = (
    <label className="ct-mail-check ct-mail-check--all">
      <input
        type="checkbox"
        checked={allSelected}
        ref={(el) => {
          if (el) el.indeterminate = someSelected;
        }}
        onChange={() => setSelected(allSelected ? new Set() : new Set(list.map((n) => n.id)))}
        aria-label={t("notifications.mail.selectAll")}
        disabled={list.length === 0}
      />
    </label>
  );

  const listView = (
    <>
      {selecting ? (
        /* Selection mode: a contextual action bar replaces the search row. */
        <div className="ct-mail-selectbar" role="toolbar" aria-label={t("notifications.mail.bulkLabel")}>
          <IconAction icon={X} label={t("notifications.mail.cancelSelection")} onClick={exitSelection} />
          {/* Phones show just the number (mail-app style); wider screens show "2 selected". */}
          <span className="ct-mail-selectbar__count" aria-live="polite">
            {selected.size > 0 ? (
              <>
                <span className="ct-mail-selectbar__num" aria-hidden>
                  {selected.size}
                </span>
                <span className="ct-mail-selectbar__label">{t("notifications.mail.selectedCount", { count: selected.size })}</span>
              </>
            ) : (
              <span className="ct-mail-selectbar__hint">{t("notifications.mail.selectHint")}</span>
            )}
          </span>
          {selectAllBox}
          {selected.size > 0 ? <div className="ct-mail-selectbar__actions">{bulkActions}</div> : null}
        </div>
      ) : (
        <div className="ct-mail-toolbar">
          <form
            className="ct-mail-search"
            role="search"
            onSubmit={(e) => {
              e.preventDefault();
              setAppliedSearch(searchInput);
            }}
          >
            <Search className="ct-mail-search__icon h-4 w-4" aria-hidden />
            <input
              ref={searchRef}
              type="search"
              className="ct-mail-search__input"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t("notifications.inbox.searchPlaceholder")}
              aria-label={t("notifications.inbox.searchAria")}
              enterKeyHint="search"
            />
            {searchInput ? (
              <button
                type="button"
                className="ct-mail-search__clear"
                onClick={() => {
                  setSearchInput("");
                  setAppliedSearch("");
                  searchRef.current?.focus();
                }}
                aria-label={t("notifications.inbox.clearSearch")}
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            ) : null}
          </form>
        </div>
      )}

      {isRefreshing ? (
        <div className="ct-mail-refresh" role="status" aria-live="polite">
          <InlineSpinner />
          {t("dashboard.refresh.updating")}
        </div>
      ) : null}

      {isInitialLoad ? (
        <NotificationInboxListSkeleton rows={8} className="rounded-none border-0 shadow-none" />
      ) : listError && list.length === 0 ? (
        <div className="ct-mail-empty">
          <span className="ct-mail-empty__icon" aria-hidden>
            <Inbox className="h-5 w-5" />
          </span>
          <p className="ct-mail-empty__title">{t("notifications.inbox.loadErrorTitle")}</p>
          <p className="ct-mail-empty__body">{listError}</p>
          <Button type="button" variant="outline" className="ct-mail-btn" onClick={() => void loadNotifications({ reset: true })}>
            {t("notifications.inbox.retry")}
          </Button>
        </div>
      ) : list.length === 0 ? (
        <div className="ct-mail-empty">
          <span className="ct-mail-empty__icon" aria-hidden>
            {searching ? <Search className="h-5 w-5" /> : <emptyCopy.icon className="h-5 w-5" />}
          </span>
          <p className="ct-mail-empty__title">
            {searching ? t("notifications.inbox.searchEmptyTitle", { query: appliedSearch.trim() }) : emptyCopy.title}
          </p>
          <p className="ct-mail-empty__body">{searching ? t("notifications.inbox.searchEmptyBody") : emptyCopy.body}</p>
        </div>
      ) : (
        <ul className={cn("ct-mail-rows", selecting && "ct-mail-rows--selecting")} aria-label={folderLabel(folder)}>
          {list.map((n) => {
            const unread = !n.read;
            const isSelected = selected.has(n.id);
            const starLabel = n.starred ? t("notifications.mail.unstar") : t("notifications.mail.star");
            return (
              <li key={n.id} className={cn("ct-mail-row", unread && "ct-mail-row--unread", isSelected && "ct-mail-row--selected")}>
                <label className="ct-mail-check">
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => toggleSelected(n.id)}
                    aria-label={`${t("notifications.mail.select")}: ${n.title}`}
                  />
                </label>
                <button
                  type="button"
                  className={cn("ct-mail-symbol ct-mail-row__star", n.starred && "ct-mail-symbol--on")}
                  onClick={() => void run([n.id], n.starred ? "unstar" : "star")}
                  aria-pressed={Boolean(n.starred)}
                  aria-label={`${starLabel}: ${n.title}`}
                  title={starLabel}
                >
                  <Star className="h-[1.125rem] w-[1.125rem]" aria-hidden />
                </button>
                <span className="ct-mail-row__actions">
                  <button
                    type="button"
                    className="ct-mail-symbol ct-mail-symbol--archive"
                    onClick={() => void run([n.id], n.archived ? "unarchive" : "archive")}
                    aria-label={`${n.archived ? t("notifications.mail.unarchive") : t("notifications.mail.archive")}: ${n.title}`}
                    title={n.archived ? t("notifications.mail.unarchive") : t("notifications.mail.archive")}
                  >
                    {n.archived ? (
                      <ArchiveRestore className="h-[1.125rem] w-[1.125rem]" aria-hidden />
                    ) : (
                      <Archive className="h-[1.125rem] w-[1.125rem]" aria-hidden />
                    )}
                  </button>
                  <button
                    type="button"
                    className="ct-mail-symbol ct-mail-symbol--read"
                    onClick={() => void run([n.id], unread ? "read" : "unread")}
                    aria-label={`${unread ? t("notifications.mail.markRead") : t("notifications.mail.markUnread")}: ${n.title}`}
                    title={unread ? t("notifications.mail.markRead") : t("notifications.mail.markUnread")}
                  >
                    {unread ? (
                      <MailOpen className="h-[1.125rem] w-[1.125rem]" aria-hidden />
                    ) : (
                      <Mail className="h-[1.125rem] w-[1.125rem]" aria-hidden />
                    )}
                  </button>
                </span>
                <button
                  type="button"
                  className="ct-mail-row__open"
                  onClick={() => onRowClick(n.id)}
                  onPointerDown={(e) => startLongPress(e, n.id)}
                  onPointerMove={moveLongPress}
                  onPointerUp={cancelLongPress}
                  onPointerLeave={cancelLongPress}
                  onPointerCancel={cancelLongPress}
                  onContextMenu={(e) => {
                    if (lastPointerTouch.current) e.preventDefault(); // long-press selects instead of the browser menu
                  }}
                  aria-pressed={selecting ? isSelected : undefined}
                >
                  <span className="ct-mail-row__dot" aria-hidden />
                  <span className="ct-mail-row__category">{inboxNotificationCategoryLabel(getNotificationCategory(n), t)}</span>
                  <span className="ct-mail-row__line">
                    <span className="ct-mail-row__subject">
                      {unread ? <span className="sr-only">{t("notifications.inbox.unreadBadge")}: </span> : null}
                      {n.title}
                    </span>
                    {n.message ? <span className="ct-mail-row__preview">{n.message}</span> : null}
                  </span>
                  <time className="ct-mail-row__time" dateTime={n.createdAt}>
                    {formatListTime(n.createdAt, i18n.language)}
                  </time>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {list.length > 0 ? (
        <div className="ct-mail-foot">
          <p className="ct-mail-foot__range">
            {t("notifications.mail.range", { from: page * PAGE_SIZE + 1, to: page * PAGE_SIZE + list.length })}
          </p>
          {showPager ? (
            <nav className="ct-mail-pager" aria-label={t("notifications.mail.pagination")}>
              <button
                type="button"
                className="ct-mail-page ct-mail-page--arrow"
                disabled={page === 0 || loading}
                onClick={() => goToPage(page - 1)}
                aria-label={t("notifications.mail.prevPage")}
              >
                <ChevronLeft className="h-4 w-4" aria-hidden />
              </button>
              {Array.from({ length: pageCount }, (_, i) => {
                const isNext = i === pageCursors.length; // the page reachable via nextCursor
                return (
                  <button
                    key={i}
                    type="button"
                    className={cn("ct-mail-page", i === page && "ct-mail-page--current")}
                    aria-current={i === page ? "page" : undefined}
                    aria-label={t("notifications.mail.pageLabel", { page: i + 1 })}
                    disabled={loading}
                    onClick={() => (isNext ? goNextPage() : goToPage(i))}
                  >
                    {i + 1}
                  </button>
                );
              })}
              <button
                type="button"
                className="ct-mail-page ct-mail-page--arrow"
                disabled={!nextCursor || loading}
                onClick={goNextPage}
                aria-label={t("notifications.mail.nextPage")}
              >
                <ChevronRight className="h-4 w-4" aria-hidden />
              </button>
            </nav>
          ) : null}
        </div>
      ) : null}
    </>
  );

  const messageMissing = Boolean(messageId) && !message && !isInitialLoad;

  return (
    <div className={cn("ct-mail", selecting && "ct-mail--selecting")}>
      <header className="ct-mail-head">
        <div className="ct-mail-head__text">
          <div className="min-w-0">
            <h1 className="ct-mail-head__title">{title}</h1>
            <p className="ct-mail-head__summary" aria-live="polite">
              {unreadCount > 0 ? <span className="ct-mail-head__dot" aria-hidden /> : null}
              <span className="ct-mail-head__summary-text">
                {unreadCount > 0 ? t("notifications.inbox.summaryUnread", { count: unreadCount }) : t("notifications.inbox.allCaughtUp")}
              </span>
            </p>
          </div>
        </div>
        <div className="ct-mail-head__actions">
          {/* Rows carry no checkboxes, so selection mode is switched on here (or by long-press on touch). */}
          {!message && list.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              className="ct-mail-btn ct-mail-head__select"
              onClick={() => setSelecting((v) => !v)}
              aria-pressed={selecting}
              aria-label={selecting ? t("notifications.mail.cancelSelection") : t("notifications.mail.select")}
              title={selecting ? t("notifications.mail.cancelSelection") : t("notifications.mail.select")}
            >
              <ListChecks className="h-4 w-4" aria-hidden />
              <span className="ct-mail-head__btn-label">
                {selecting ? t("notifications.mail.cancelSelection") : t("notifications.mail.select")}
              </span>
            </Button>
          ) : null}
          {unreadCount > 0 ? (
            <Button
              type="button"
              variant="outline"
              className="ct-mail-btn ct-mail-head__markall"
              onClick={() => void markAllRead()}
              aria-label={t("notifications.inbox.markAllRead")}
              title={t("notifications.inbox.markAllRead")}
            >
              <CheckCheck className="h-4 w-4" aria-hidden />
              <span className="ct-mail-head__btn-label">{t("notifications.inbox.markAllRead")}</span>
            </Button>
          ) : null}
        </div>
      </header>

      <div className={cn("ct-mail-tabs-wrap", tabsOverflowEnd && "ct-mail-tabs-wrap--more")}>
        <nav
          ref={tabsRef}
          className="ct-mail-tabs"
          aria-label={t("notifications.mail.foldersLabel")}
          onScroll={updateTabsOverflow}
        >
          {FOLDERS.map((f) => (
            <button
              key={f}
              type="button"
              className={cn("ct-mail-tab", folder === f && "ct-mail-tab--active")}
              aria-current={folder === f ? "page" : undefined}
              onClick={() => setFolder(f)}
            >
              {folderLabel(f)}
              {f === "unread" && unreadCount > 0 ? (
                <span className="ct-mail-tab__count">{unreadCount > 99 ? "99+" : unreadCount}</span>
              ) : null}
            </button>
          ))}
        </nav>
      </div>

      <section className="ct-mail-main" aria-label={folderLabel(folder)}>
        {message ? (
          renderMessage(message)
        ) : messageMissing ? (
          <div className="ct-mail-empty">
            <span className="ct-mail-empty__icon" aria-hidden>
              <Inbox className="h-5 w-5" />
            </span>
            <p className="ct-mail-empty__title">{t("notifications.mail.messageMissing")}</p>
            <Button type="button" variant="outline" className="ct-mail-btn" onClick={closeMessage}>
              <ArrowLeft className="h-4 w-4" aria-hidden />
              {t("notifications.mail.back")}
            </Button>
          </div>
        ) : (
          listView
        )}
      </section>

      <AlertDialog open={confirmDelete !== null} onOpenChange={(open) => !open && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("notifications.mail.deleteTitle", { count: confirmDelete?.length ?? 1 })}</AlertDialogTitle>
            <AlertDialogDescription>{t("notifications.mail.deleteBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("notifications.mail.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                const ids = confirmDelete ?? [];
                setConfirmDelete(null);
                if (message && ids.includes(message.id)) closeMessage();
                void run(ids, "delete");
              }}
            >
              {t("notifications.inbox.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
