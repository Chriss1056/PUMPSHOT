/**
 * Formatting shared by the UI and the PDFs, so amounts and dates look the same everywhere.
 * Implemented by hand (not Intl) so the output never contains characters the PDF font
 * can't render (some ICU versions use narrow no-break spaces for grouping).
 */

/** 1234.5 → "1.234,50" */
export function formatAmount(value: number): string {
  const cents = Math.round((Number.isFinite(value) ? value : 0) * 100);
  const [int, dec] = (Math.abs(cents) / 100).toFixed(2).split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${cents < 0 ? "-" : ""}${grouped},${dec}`;
}

/** 1234.5 → "1.234,50 €" */
export const formatEuro = (value: number): string => `${formatAmount(value)} €`;

/** "2026-11-29" → "29.11.2026" (Austrian short date, as printed on invoices). */
export function isoToAt(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!match) return iso;
  const [, y, m, d] = match;
  return `${Number(d)}.${Number(m)}.${y}`;
}

/** "29.11.2026" or "1.12.2026" → "2026-12-01"; returns "" if it isn't a date. */
export function atToIso(at: string): string {
  const match = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(at.trim());
  if (!match) return /^\d{4}-\d{2}-\d{2}$/.test(at.trim()) ? at.trim() : "";
  const [, d, m, y] = match;
  return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

/** Today's date in Austria as "YYYY-MM-DD". */
export function todayIso(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Vienna",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}
