/**
 * Data saver on, or a 2G/3G link: speculative downloads (the other language, dashboards a visitor
 * may never open) wait until they are actually needed. Unknown connections (Safari, Firefox) are
 * treated as fine.
 */
export function connectionDiscouragesPrefetch(): boolean {
  if (typeof navigator === "undefined") return false;
  const connection = (
    navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }
  ).connection;
  return connection?.saveData === true || /(^|-)(2g|3g)$/.test(connection?.effectiveType ?? "");
}
