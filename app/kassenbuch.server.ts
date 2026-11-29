import { normalizePaymentType } from "./lib/kassenbuch";

/** Thin client for the external Kassenbuch PHP API. */

const DEFAULT_API_URL = "https://scipnet.org/kassenbuch_api.php";

type KassenbuchAction = "load" | "add" | "update" | "delete";

/** Row as stored by the PHP API. */
export interface KassenbuchRow {
  id: number;
  date: string;
  beleg: string;
  descr: string;
  income: string;
  expense: string;
  payment: string;
  receipt: string;
}

export async function kassenbuchRequest<T = unknown>(
  action: KassenbuchAction,
  body?: unknown,
): Promise<T> {
  const baseUrl = process.env.KASSENBUCH_API_URL || DEFAULT_API_URL;
  const url = new URL(baseUrl);
  url.searchParams.set("action", action);

  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (process.env.KASSENBUCH_API_KEY) headers["X-Api-Key"] = process.env.KASSENBUCH_API_KEY;

  const res = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Kassenbuch API "${action}" failed with HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

const toAmount = (value: unknown): string => {
  const n = typeof value === "number" ? value : parseFloat(String(value));
  return (Number.isFinite(n) ? n : 0).toFixed(2);
};

/** Maps an entry coming from the UI to the PHP API's field names. */
export function toKassenbuchRow(entry: Partial<Entry>): Omit<KassenbuchRow, "id"> {
  return {
    date: String(entry.date ?? ""),
    beleg: String(entry.invoiceid ?? ""),
    descr: String(entry.description ?? ""),
    income: toAmount(entry.input),
    expense: toAmount(entry.output),
    payment: normalizePaymentType(String(entry.type ?? "")),
    receipt: entry.invoice ? "Ja" : "Nein",
  };
}
