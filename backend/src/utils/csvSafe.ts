/**
 * CSV cells that are safe to open in a spreadsheet (audit P3-3, CSV/formula injection).
 *
 * User-controlled text (staff names, job titles, business/location/table names, reasons, notes…)
 * that starts with = + - @ TAB or CR is evaluated as a formula by Excel/LibreOffice/Sheets. Such a
 * cell is prefixed with an apostrophe (OWASP recommendation), then quoted per RFC 4180.
 *
 * Numbers that CareTip formats itself (amounts, counts) are passed as `number` and are never
 * prefixed, so a legitimate value keeps its numeric meaning. Never pass a number that came from
 * user input as a number.
 */
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

export function csvCell(value: string | number | boolean | null | undefined): string {
  if (value == null) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "true" : "false";
  let s = String(value);
  if (FORMULA_TRIGGER.test(s)) s = `'${s}`;
  return /[",\r\n']/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvRow(cells: Array<string | number | boolean | null | undefined>): string {
  return cells.map(csvCell).join(",");
}

/** Fixed two-decimal EUR amount as a plain (unprefixed) CSV value, e.g. 12.5 → "12.50". */
export function csvEur(amount: number | null | undefined): string {
  if (amount == null || !Number.isFinite(amount)) return "";
  return amount.toFixed(2);
}
