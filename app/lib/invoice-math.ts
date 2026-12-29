/**
 * Invoice amounts, shared by the invoice generator, its PDF and the Shopify order, so all three
 * show the same cents:
 *  - the unit price after discount is rounded to whole cents (Shopify stores unit prices),
 *  - a line total is that unit price × quantity,
 *  - VAT is calculated once per tax rate from the gross total of that rate and then spread over
 *    its lines, so the lines add up exactly to the totals.
 */

export type PricedItem = Pick<Item, "quantity" | "gross" | "tax" | "discount" | "allowDiscount">;

export interface PricedLine {
  quantity: number;
  /** Unit price incl. VAT after discount, in whole cents. */
  unitGross: number;
  lineGross: number;
  /** VAT contained in lineGross. */
  lineTax: number;
}

export interface InvoiceAmounts extends Total {
  lines: PricedLine[];
}

/** Commercial rounding to cents (1.825 → 1.83), robust against binary float noise. */
export function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Number((value * 100).toPrecision(12))) / 100;
}

export const normalizeQuantity = (quantity: number): number =>
  Math.max(1, Math.round(Number(quantity) || 1));

export const normalizeRate = (rate: number): number => round2(Math.max(0, Number(rate) || 0));

export function effectiveDiscount(item: Pick<Item, "discount" | "allowDiscount">): number {
  if (item.allowDiscount === false) return 0;
  return Math.min(100, Math.max(0, Number(item.discount) || 0));
}

export function priceItem(item: PricedItem): { quantity: number; unitGross: number; lineGross: number } {
  const quantity = normalizeQuantity(item.quantity);
  const gross = Math.max(0, Number(item.gross) || 0);
  const unitGross = round2(gross * (1 - effectiveDiscount(item) / 100));
  return { quantity, unitGross, lineGross: round2(unitGross * quantity) };
}

/** VAT contained in a gross amount: 120 at 20 % → 20. */
const vatIn = (gross: number, rate: number): number =>
  rate > 0 ? round2((gross * rate) / (100 + rate)) : 0;

export function calculateInvoice(items: readonly PricedItem[]): InvoiceAmounts {
  const lines: PricedLine[] = items.map((item) => ({ ...priceItem(item), lineTax: 0 }));

  const groups = new Map<number, number[]>();
  items.forEach((item, index) => {
    const rate = normalizeRate(item.tax);
    groups.set(rate, [...(groups.get(rate) ?? []), index]);
  });

  const byRate: TaxRateTotal[] = [];
  for (const [rate, indexes] of groups) {
    const gross = round2(indexes.reduce((sum, i) => sum + lines[i].lineGross, 0));
    const tax = vatIn(gross, rate);
    let assigned = 0;
    for (const i of indexes) {
      lines[i].lineTax = vatIn(lines[i].lineGross, rate);
      assigned += lines[i].lineTax;
    }
    // Rounding per line can be a cent off the rate's VAT: correct it on the largest line.
    const difference = round2(tax - assigned);
    if (difference !== 0) {
      const largest = indexes.reduce((a, b) => (lines[b].lineGross > lines[a].lineGross ? b : a));
      lines[largest].lineTax = round2(lines[largest].lineTax + difference);
    }
    byRate.push({ rate, tax });
  }
  byRate.sort((a, b) => b.rate - a.rate);

  const totalGross = round2(lines.reduce((sum, line) => sum + line.lineGross, 0));
  const totalTax = round2(byRate.reduce((sum, r) => sum + r.tax, 0));
  return { lines, byRate, totalGross, totalTax, totalNet: round2(totalGross - totalTax) };
}

/** 20 → "20", 7.5 → "7,5" (for "Umsatzsteuer 20 %" labels). */
export const formatRate = (rate: number): string =>
  String(Number(rate.toFixed(2))).replace(".", ",");
