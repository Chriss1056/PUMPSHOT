import { authenticate } from "../shopify.server";
import { kassenbuchRequest, type KassenbuchRow } from "../kassenbuch.server";
import { normalizePaymentType, recalcBalances } from "../lib/kassenbuch";

export const action = async ({ request }: { request: Request }) => {
  await authenticate.admin(request);

  try {
    const rows = await kassenbuchRequest<KassenbuchRow[]>("load");

    const entries: Entry[] = (Array.isArray(rows) ? rows : []).map((row) => ({
      id: row.id !== undefined && row.id !== null && String(row.id) !== "" ? Number(row.id) : undefined,
      // The UI works with plain dates; strip a time part if the database returns DATETIME.
      date: String(row.date ?? "").slice(0, 10),
      invoiceid: row.beleg ?? "",
      description: row.descr ?? "",
      input: parseFloat(row.income) || 0,
      output: parseFloat(row.expense) || 0,
      type: normalizePaymentType(row.payment ?? ""),
      endbalance: 0,
      invoice: row.receipt === "Ja",
    }));

    return Response.json({ success: true, data: recalcBalances(entries) });
  } catch (err) {
    console.error("[kassenbuch] load failed:", err);
    return Response.json({ success: false, data: [], error: String(err) }, { status: 502 });
  }
};
