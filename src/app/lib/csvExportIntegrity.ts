/**
 * Client-side completeness check for server CSV exports (audit P2-3). The server announces how many
 * rows it is sending (X-CareTip-Export-Row-Count); a download that contains fewer is rejected instead
 * of being saved as if it were the whole ledger. Pure functions — no DOM, no fetch.
 */

/** Row count the server announced, or NaN when the header is absent (older server: no check). */
export function exportRowCountHeader(res: { headers: { get(name: string): string | null } }): number {
  const raw = res.headers.get("X-CareTip-Export-Row-Count");
  if (raw == null || raw.trim() === "") return Number.NaN;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : Number.NaN;
}

/** RFC 4180 record count (newlines inside quoted fields do not end a record). Trailing newline ignored. */
export function countCsvRecords(text: string): number {
  let records = 0;
  let inQuotes = false;
  let hasContent = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      hasContent = true;
    } else if (ch === "\n" && !inQuotes) {
      records += 1;
      hasContent = false;
    } else if (ch !== "\r") {
      hasContent = true;
    }
  }
  return hasContent ? records + 1 : records;
}

/** True when the CSV text holds exactly `expectedRows` data rows after its header row. */
export function csvExportIsComplete(text: string, expectedRows: number): boolean {
  if (!Number.isFinite(expectedRows)) return true;
  return countCsvRecords(text) - 1 === expectedRows;
}
