/** Pure Kassenbuch helpers shared by the UI and the API routes. */

export const PAYMENT_TYPES = ["Bar", "SumUp"] as const;

/** Older entries were saved as "bar"/"sumup"; normalise to the canonical spelling. */
export function normalizePaymentType(type: string): string {
  const lower = type.trim().toLowerCase();
  const match = PAYMENT_TYPES.find((t) => t.toLowerCase() === lower);
  return match ?? type;
}

export const compareEntries = (a: Entry, b: Entry): number => {
  const dateDiff = new Date(a.date).getTime() - new Date(b.date).getTime();
  if (dateDiff !== 0) return dateDiff;
  return (a.id ?? 0) - (b.id ?? 0);
};

/** Recomputes running balances; returns entries newest first. */
export const recalcBalances = (entries: Entry[]): Entry[] => {
  let runningBalance = 0;
  const withBalance = [...entries].sort(compareEntries).map((e) => {
    runningBalance = parseFloat((runningBalance + e.input - e.output).toFixed(2));
    return { ...e, endbalance: runningBalance };
  });
  return withBalance.reverse();
};

const sumOf = (entries: Entry[]): number =>
  parseFloat(entries.reduce((sum, e) => sum + e.input - e.output, 0).toFixed(2));

export const calcMeta = (entries: Entry[]): Meta => ({
  bar: sumOf(entries.filter((e) => normalizePaymentType(e.type) === "Bar")),
  sumup: sumOf(entries.filter((e) => normalizePaymentType(e.type) === "SumUp")),
  total: sumOf(entries),
});
