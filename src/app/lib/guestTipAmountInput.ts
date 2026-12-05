import { isTipAmountInRangeEur } from "./tipAmountLimits";

/**
 * Custom tip entry. The field is text + inputmode="decimal" (not type="number"): with type="number"
 * browsers drop or reinterpret a comma, so a German guest typing "0,50" sent €50 and "2,50" €250.
 * Accepts "," or "." as the decimal separator, at most two decimals, digits only — no grouping,
 * signs or exponents, so what the guest typed is exactly the amount.
 */

/** Keeps a keystroke only if the text is still a valid partial amount; otherwise returns null. */
export function sanitizeTipAmountInput(raw: string): string | null {
  const value = raw.replace(/\s+/g, "");
  if (value === "") return "";
  return /^\d{0,4}([.,]\d{0,2})?$/.test(value) ? value : null;
}

/** Parsed euro amount, or null when the text is not a complete amount. */
export function parseTipAmountInput(raw: string): number | null {
  const value = raw.replace(/\s+/g, "");
  if (!/^\d{1,4}([.,]\d{1,2})?$/.test(value) && !/^\d{1,4}[.,]$/.test(value)) return null;
  const n = Number(value.replace(",", ".").replace(/[.,]$/, ""));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

export type TipAmountInputState = "empty" | "valid" | "out_of_range";

export function tipAmountInputState(raw: string): TipAmountInputState {
  if (raw.replace(/\s+/g, "") === "") return "empty";
  const n = parseTipAmountInput(raw);
  return n != null && isTipAmountInRangeEur(n) ? "valid" : "out_of_range";
}
