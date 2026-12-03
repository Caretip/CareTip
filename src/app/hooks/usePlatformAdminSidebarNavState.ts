import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation } from "react-router";
import { resolvePlatformAdminActiveGroupId } from "../components/platform/platformAdminNav";

export function usePlatformAdminSidebarNavState() {
  const { pathname } = useLocation();

  const activeGroupId = useMemo(() => resolvePlatformAdminActiveGroupId(pathname), [pathname]);

  // Start with the route's group already open. Starting from null and opening it in the effect below
  // mounted the active group collapsed on every page load and then animated it open, so for a moment
  // only its first link(s) were visible (e.g. System showed just "System Health").
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(() => resolvePlatformAdminActiveGroupId(pathname));

  useEffect(() => {
    setExpandedGroupId(activeGroupId);
  }, [activeGroupId]);

  const isExpanded = useCallback(
    (groupId: string) => expandedGroupId === groupId,
    [expandedGroupId],
  );

  const toggleGroup = useCallback((groupId: string) => {
    setExpandedGroupId((prev) => (prev === groupId ? null : groupId));
  }, []);

  return { activeGroupId, isExpanded, toggleGroup };
}
