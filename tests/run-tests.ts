import fs from "node:fs";
import path from "node:path";
import { FakeStore } from "./fake-store";
import {
  fiscalYear,
  resolveNextInvoiceId,
  incrementInvoiceId,
  InvoiceCounterError,
} from "../app/invoice-number.server";
import { action as webhookAction } from "../app/routes/webhooks.order_created";
import { action as orderCreateAction } from "../app/routes/api.order.create";
import { action as pdfAction } from "../app/routes/api.invoicepdf.get";
import { loader as nextIdLoader } from "../app/routes/api.invoiceid.get";
import { action as kbLoad } from "../app/routes/api.kassenbuch.load";
import { action as kbUpdate } from "../app/routes/api.kassenbuch.update";
import { action as kbAdd } from "../app/routes/api.kassenbuch.add";
import { calcMeta, recalcBalances, normalizePaymentType } from "../app/lib/kassenbuch";
import { buildEpcQrPayload, buildInvoicePdf } from "../app/lib/invoice-pdf";
import { buildHint } from "../app/lib/invoice-hints";
import { COMPANY, COMPANY_ADDRESS } from "../app/lib/company";
import { calculateInvoice, priceItem, round2 } from "../app/lib/invoice-math";
import { createExpiringTokenMigration } from "../app/expiring-token.server";
import { atToIso, formatAmount, formatEuro, isoToAt, todayIso } from "../app/lib/format";

const OUT = process.argv[2];
const g = globalThis as any;
const Y = fiscalYear();
const id = (n: number, y = Y) => `${y}-${String(n).padStart(5, "0")}`;

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    passed++;
    console.log(`  PASS ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail));
  }
}
function section(name: string) {
  console.log(`\n== ${name}`);
}
function reset(store: FakeStore, webhookSession = true) {
  delete g.__pumpshotPendingCounter;
  g.__mockAdmin = store.admin;
  g.__mockWebhookSession = webhookSession ? { id: "offline_test" } : null;
  g.__mockUnauthenticated = false;
}
const post = (url: string, body: unknown) =>
  new Request(`https://app.test/${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const webhook = (orderGid: string, source = "web") =>
  webhookAction({ request: post("webhooks/order_created", { admin_graphql_api_id: orderGid, source_name: source }) } as any);
const silence = async <T>(fn: () => Promise<T>): Promise<T> => {
  const { error, warn, log } = console;
  console.error = console.warn = console.log = () => {};
  try { return await fn(); } finally { Object.assign(console, { error, warn, log }); }
};

const manualBody = (overrides: Partial<Data> = {}) => ({
  items: [{ description: "Produkt", quantity: 2, net: 1.825, gross: 2.19, tax: 20, allowDiscount: true, discount: 0, lineTotalGross: 4.38, inputMode: "gross" }],
  data: { orderNumber: "M-1", invoiceDate: "29.11.2026", deliveryDate: "29.11.2026", paymenttype: "Bar", customerNumber: "", refrence: "", contactPerson: COMPANY.contactPerson, email: COMPANY.email, customerEmail: "kunde@example.com", customerName: "Max Muster", customerAddress: "Hauptstraße 1\n4020 Linz\nÖsterreich", customerUID: "", company: COMPANY.name, companyAddress: COMPANY_ADDRESS, companyUID: COMPANY.uid, hint: buildHint("Bar"), ...overrides },
  invoice_id: "1999-99999", // must be ignored by the server
});

async function main() {
  // ───────────────────────────────────────────────
  section("resolveNextInvoiceId / incrementInvoiceId");
  check("missing counter → YYYY-00001", resolveNextInvoiceId(null, 2026) === "2026-00001");
  check("empty counter → YYYY-00001", resolveNextInvoiceId("  ", 2026) === "2026-00001");
  check("same-year counter used as is", resolveNextInvoiceId("2026-00042", 2026) === "2026-00042");
  check("manual short form normalised", resolveNextInvoiceId(" 2026-181 ", 2026) === "2026-00181");
  check("previous-year counter rolls over", resolveNextInvoiceId("2025-00150", 2026) === "2026-00001");
  check("later-year counter never moves backwards", resolveNextInvoiceId("2027-00003", 2026) === "2027-00003");
  const throws = (v: string) => { try { resolveNextInvoiceId(v, 2026); return false; } catch (e) { return e instanceof InvoiceCounterError; } };
  check("malformed counter rejected (no silent restart)", throws("181") && throws("garbage") && throws("2026-00000") && throws("26-00001"));
  check("increment pads", incrementInvoiceId("2026-00099") === "2026-00100");

  // ───────────────────────────────────────────────
  section("Concurrent allocation (10 webhooks + 5 manual invoices + 3 duplicate deliveries)");
  {
    const store = new FakeStore(id(41));
    reset(store);
    const orderIds = Array.from({ length: 10 }, (_, i) => `gid://shopify/Order/${i + 1}`);
    orderIds.forEach((o) => store.addOrder({ id: o, sourceName: "web", metafield: null }));
    const results = await silence(() =>
      Promise.all([
        ...orderIds.map((o) => webhook(o)),
        ...Array.from({ length: 5 }, () => orderCreateAction({ request: post("api/order/create", manualBody()) } as any)),
        webhook(orderIds[0]), webhook(orderIds[0]), webhook(orderIds[0]), // duplicate deliveries
      ]),
    );
    const bodies = await Promise.all(results.map((r) => r.json()));
    check("all responses OK", results.every((r) => r.status === 200), results.map((r) => r.status));
    const assigned = [...store.orders.values()].map((o) => o.metafield);
    const expected = Array.from({ length: 15 }, (_, i) => id(41 + i));
    check("15 orders, 15 distinct numbers", new Set(assigned).size === 15 && assigned.length === 15, assigned);
    check("numbers are contiguous 00041..00055", JSON.stringify([...assigned].sort()) === JSON.stringify(expected), [...assigned].sort());
    check("counter ends at 00056", store.counter === id(56), store.counter);
    const dupBodies = bodies.slice(15);
    check("duplicate deliveries return the first assignment", dupBodies.every((b) => b.invoiceId === store.orders.get(orderIds[0])!.metafield), dupBodies);
    const manualIds = bodies.slice(10, 15).map((b) => b.invoiceId);
    check("manual invoices get server-assigned ids (client id ignored)", manualIds.every((x) => /^\d{4}-\d{5}$/.test(x) && x !== "1999-99999"), manualIds);
  }

  // ───────────────────────────────────────────────
  section("Manual invoice failure paths");
  {
    const store = new FakeStore(id(10));
    reset(store);
    const bad = await silence(() => orderCreateAction({ request: post("api/order/create", manualBody({ customerEmail: "rejected@example.com" })) } as any));
    const badBody = await bad.json();
    check("Shopify userErrors → 422 with message", bad.status === 422 && badBody.errors?.[0]?.message === "Email is invalid", badBody);
    check("failed creation does not burn a number", store.counter === id(10), store.counter);

    const empty = await orderCreateAction({ request: post("api/order/create", { ...manualBody(), items: [] }) } as any);
    check("no items → 400 before touching Shopify", empty.status === 400 && store.createdOrderInputs.length === 1);

    store.failCounterWrites = 3; // every retry fails
    const ok = await silence(() => orderCreateAction({ request: post("api/order/create", manualBody()) } as any));
    const okBody = await ok.json();
    check("order still succeeds if counter write fails", ok.status === 200 && okBody.invoiceId === id(10), okBody);
    check("counter unchanged after failed writes", store.counter === id(10), store.counter);
    const next = await silence(() => orderCreateAction({ request: post("api/order/create", manualBody()) } as any));
    const nextBody = await next.json();
    check("next invoice does not duplicate (in-process guard)", nextBody.invoiceId === id(11), nextBody);
    check("counter self-heals on next allocation", store.counter === id(12), store.counter);
  }

  // ───────────────────────────────────────────────
  section("Counter edited by hand");
  {
    const store = new FakeStore(id(181));
    reset(store);
    const peek = () => nextIdLoader({ request: new Request("https://app.test/api/invoiceid/get") } as any);
    const create = async () => (await silence(() => orderCreateAction({ request: post("api/order/create", manualBody()) } as any))).json();
    const first = await create();
    check("invoice gets 00181", first.invoiceId === id(181), first);
    store.counter = id(181); // e.g. test order deleted, number handed out again
    check("preview follows a lower manual value", (await (await peek()).json()).nextInvoiceId === id(181));
    const again = await create();
    check("next invoice uses the manual value", again.invoiceId === id(181) && store.counter === id(182), { again, counter: store.counter });
    store.counter = id(500);
    store.addOrder({ id: "gid://shopify/Order/88", sourceName: "web", metafield: null });
    await silence(() => webhook("gid://shopify/Order/88"));
    check("webhook uses a higher manual value", store.orders.get("gid://shopify/Order/88")!.metafield === id(500) && store.counter === id(501));

    store.failCounterWrites = 3;
    await create(); // uses 00501, counter write fails → stays 00501
    check("failed counter write keeps stored value", store.counter === id(501), store.counter);
    check("...but the preview skips the used number", (await (await peek()).json()).nextInvoiceId === id(502));
    store.counter = id(700); // edited by hand meanwhile
    check("manual edit beats the in-process memory", (await (await peek()).json()).nextInvoiceId === id(700));
    const after = await create();
    check("...also for the next invoice", after.invoiceId === id(700) && store.counter === id(701), { after, counter: store.counter });

    // Counter write keeps failing: the app shows the next number and retries the write.
    store.failCounterWrites = 4; // 3 attempts after the invoice + the retry on the next preview
    await create(); // uses 00701
    check("failed write + failed retry: counter unchanged", store.counter === id(701), store.counter);
    check("...preview still skips the used number", (await (await peek()).json()).nextInvoiceId === id(702));
    store.counter = id(701); // saved by hand with the SAME value (e.g. to re-use 00701)
    check("manual save with the same value is noticed without a restart", (await (await peek()).json()).nextInvoiceId === id(701));
    const reused = await create();
    check("...and used for the next invoice", reused.invoiceId === id(701) && store.counter === id(702), { reused, counter: store.counter });

    // Counter write fails once: the next preview writes it, so Shopify admin shows it too.
    store.failCounterWrites = 3;
    await create(); // uses 00702
    check("failed write leaves the counter behind", store.counter === id(702), store.counter);
    const repairedPeek = (await (await peek()).json()).nextInvoiceId;
    check("next preview repairs the stored counter", repairedPeek === id(703) && store.counter === id(703), { repairedPeek, counter: store.counter });
    store.counter = id(900);
    check("edits after a repair are used as usual", (await (await peek()).json()).nextInvoiceId === id(900));

    store.counter = "181";
    const bad = await peek();
    const badBody = await bad.json();
    check("malformed counter → 409 with explanation", bad.status === 409 && badBody.nextInvoiceId === null && /JJJJ-NNNNN/.test(badBody.error), badBody);
    check("preview response is not cacheable", bad.headers.get("cache-control") === "no-store");
    const before = store.createdOrderInputs.length;
    const badCreate = await silence(() => orderCreateAction({ request: post("api/order/create", manualBody()) } as any));
    check("malformed counter → no order created (409)", badCreate.status === 409 && store.createdOrderInputs.length === before, badCreate.status);
    store.addOrder({ id: "gid://shopify/Order/89", sourceName: "web", metafield: null });
    const badHook = await silence(() => webhook("gid://shopify/Order/89"));
    check("malformed counter → webhook 500 (Shopify retries), nothing assigned", badHook.status === 500 && store.orders.get("gid://shopify/Order/89")!.metafield === null && store.counter === "181");
  }

  // ───────────────────────────────────────────────
  section("orderCreate partial responses");
  {
    const store = new FakeStore(id(181));
    reset(store);
    store.partialErrorOnCreate = true;
    const res = await silence(() => orderCreateAction({ request: post("api/order/create", manualBody()) } as any));
    const body = await res.json();
    const created = [...store.orders.values()];
    check("partial GraphQL error after creation → success", res.status === 200 && body.success === true && body.invoiceId === id(181), body);
    check("number counted as used", store.counter === id(182), store.counter);
    check("exactly one order, carrying the number", created.length === 1 && created[0].metafield === id(181), created);
    store.partialErrorOnCreate = false;

    store.dropMetafieldOnCreate = true;
    const res2 = await silence(() => orderCreateAction({ request: post("api/order/create", manualBody()) } as any));
    const body2 = await res2.json();
    const order2 = [...store.orders.values()].at(-1)!;
    check("missing order metafield is set afterwards", body2.invoiceId === id(182) && order2.metafield === id(182), { body2, order2 });
    await silence(() => webhook(order2.id));
    check("orders/create webhook then keeps that number", order2.metafield === id(182) && store.counter === id(183), { order2, counter: store.counter });
    store.dropMetafieldOnCreate = false;
  }

  // ───────────────────────────────────────────────
  section("Year rollover");
  {
    const store = new FakeStore(id(150, Y - 1));
    reset(store);
    store.addOrder({ id: "gid://shopify/Order/77", sourceName: "web", metafield: null });
    await silence(() => webhook("gid://shopify/Order/77"));
    check("first invoice of the year gets YYYY-00001", store.orders.get("gid://shopify/Order/77")!.metafield === id(1), store.orders.get("gid://shopify/Order/77"));
    check("counter → YYYY-00002", store.counter === id(2), store.counter);
    const peek = await (await nextIdLoader({ request: new Request("https://app.test/api/invoiceid/get") } as any)).json();
    check("api/invoiceid/get shows next number", peek.nextInvoiceId === id(2), peek);
    const stale = new FakeStore(id(9, Y - 1));
    reset(stale);
    const peek2 = await (await nextIdLoader({ request: new Request("https://app.test/api/invoiceid/get") } as any)).json();
    check("preview already shows rolled-over number", peek2.nextInvoiceId === id(1), peek2);
  }

  // ───────────────────────────────────────────────
  section("Webhook edge cases");
  {
    const store = new FakeStore(id(5));
    reset(store, false);
    store.addOrder({ id: "gid://shopify/Order/9", sourceName: "web", metafield: null });
    const noSession = await silence(() => webhook("gid://shopify/Order/9"));
    check("no stored session → 503 (Shopify retries)", noSession.status === 503);
    reset(store, true);
    store.addOrder({ id: "gid://shopify/Order/10", sourceName: "pos", metafield: null });
    const pos = await silence(() => webhook("gid://shopify/Order/10", "pos"));
    check("POS order → 200 without number", pos.status === 200 && store.orders.get("gid://shopify/Order/10")!.metafield === null);
    check("counter untouched by POS/no-session", store.counter === id(5), store.counter);
  }

  // ───────────────────────────────────────────────
  section("Automatic PDF for Shopify orders");
  {
    const store = new FakeStore(id(42));
    reset(store);
    const details = {
      name: "#1001",
      processedAt: "2026-11-15T10:00:00Z",
      customAttributes: [{ key: "reference", value: "from another app" }],
      email: "kunde@example.com",
      taxesIncluded: true,
      displayFinancialStatus: "PAID",
      customer: { id: "gid://shopify/Customer/555", firstName: "Alt", lastName: "Name", defaultEmailAddress: { emailAddress: "alt@example.com" }, defaultAddress: { firstName: "Alt", lastName: "Name", company: null, address1: "Alte Gasse 9", address2: null, zip: "1010", city: "Wien", country: "Austria" } },
      billingAddress: { firstName: "Max", lastName: "Muster", company: null, address1: "Hauptstraße 1", address2: null, zip: "4020", city: "Linz", country: "Austria" },
      lineItems: { nodes: [
        { name: "PUMPSHOT Energy 24er", quantity: 2, taxable: true, originalTotalSet: { shopMoney: { amount: "52.56" } }, totalDiscountSet: { shopMoney: { amount: "5.26" } }, taxLines: [{ ratePercentage: 20 }] },
        { name: "Pfand", quantity: 24, taxable: false, originalTotalSet: { shopMoney: { amount: "6.00" } }, totalDiscountSet: { shopMoney: { amount: "0.00" } }, taxLines: [] },
      ] },
      shippingLines: { nodes: [{ originalPriceSet: { shopMoney: { amount: "4.90" } }, discountedPriceSet: { shopMoney: { amount: "4.90" } }, taxLines: [{ ratePercentage: 20 }] }] },
      totalPriceSet: { shopMoney: { amount: "58.20" } },
      totalTaxSet: { shopMoney: { amount: "8.70" } },
      taxLines: [{ ratePercentage: 20, priceSet: { shopMoney: { amount: "7.88" } } }, { ratePercentage: 20, priceSet: { shopMoney: { amount: "0.82" } } }],
    };
    store.addOrder({ id: "gid://shopify/Order/501", sourceName: "web", metafield: null, details });
    store.addOrder({ id: "gid://shopify/Order/502", sourceName: "pos", metafield: null, details });
    store.addOrder({ id: "gid://shopify/Order/503", sourceName: "web", metafield: id(7), details: { ...details, displayFinancialStatus: "PENDING" } });

    const res = await silence(() => pdfAction({ request: post("api/invoicepdf/get", { order_id: "gid://shopify/Order/501" }) } as any));
    const bytes = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(path.join(OUT, "auto-invoice-paid.pdf"), bytes);
    const text = bytes.toString("latin1");
    check("200 + application/pdf", res.status === 200 && res.headers.get("content-type") === "application/pdf");
    check("missing number assigned on demand", res.headers.get("x-invoice-id") === id(42) && store.orders.get("gid://shopify/Order/501")!.metafield === id(42), res.headers.get("x-invoice-id"));
    check("filename in Content-Disposition", res.headers.get("content-disposition") === `attachment; filename="Rechnung_${id(42)}.pdf"`);
    check("valid PDF header", text.startsWith("%PDF-"));
    check("PDF with logo stays small (< 1 MB)", bytes.length < 1024 * 1024, bytes.length);
    for (const s of ["Max Muster", "Hauptstra\xdfe 1", "4020 Linz", "ZAHLUNGSART: Onlinezahlung", "47,30 \x80", "Versand", "49,50 \x80", "8,70 \x80", "58,20 \x80", "zzgl. Umsatzsteuer 20%", "zzgl. Umsatzsteuer 0%", "RECHNUNGSDATUM: 15.11.2026", "Rechnung zur Bestellung #1001", `RECHNUNGS-NR.: ${id(42)}`]) {
      check(`PDF contains "${s.replace("\x80", "€").replace("\xdf", "ß")}"`, text.includes(s));
    }
    check("billing address preferred over customer's old address", !text.includes("Alte Gasse 9"));
    check("no discount row in the totals (lines already include it)", !text.includes("Bestellrabatt") && !text.includes("from another app"));

    const pos = await silence(() => pdfAction({ request: post("api/invoicepdf/get", { order_id: "gid://shopify/Order/502" }) } as any));
    check("POS order without number → 409, no allocation", pos.status === 409 && store.counter === id(43), { status: pos.status, counter: store.counter });

    const pending = await silence(() => pdfAction({ request: post("api/invoicepdf/get", { order_id: "gid://shopify/Order/503" }) } as any));
    const pendingBytes = Buffer.from(await pending.arrayBuffer());
    fs.writeFileSync(path.join(OUT, "auto-invoice-pending.pdf"), pendingBytes);
    const ptext = pendingBytes.toString("latin1");
    check("existing number reused", pending.headers.get("x-invoice-id") === id(7));
    check("unpaid order is not labelled as paid", ptext.includes("ZAHLUNGSART: Offen") && !ptext.includes("bereits per Onlinezahlung"));

    const bad = await pdfAction({ request: post("api/invoicepdf/get", { order_id: "123" }) } as any);
    check("invalid order_id → 400", bad.status === 400);
  }

  // ───────────────────────────────────────────────
  section("EPC payment QR payload");
  {
    const payload = buildEpcQrPayload({ name: COMPANY.name, iban: "AT12 3445 5000 0503 2271", bic: COMPANY.bic, amount: 58.2, reference: id(42) });
    const expected = ["BCD", "002", "1", "SCT", "RZOOAT2L455", "PUMPSHOT GmbH", "AT123445500005032271", "EUR58.20", "GDDS", "", id(42)].join("\n");
    check("payload matches EPC069-12 v002", payload === expected, payload);
    const zero = buildEpcQrPayload({ name: "X", iban: "AT00", amount: 0, reference: "" });
    check("zero amount omitted, no trailing separator", zero === "BCD\n002\n1\nSCT\n\nX\nAT00\n\nGDDS", zero);
  }

  // ───────────────────────────────────────────────
  section("Manual invoice PDF (browser layout, rendered in Node)");
  {
    const body = manualBody({ customerUID: "DE123456789", paymenttype: "Überweisung", hint: buildHint("Überweisung") });
    const items: Item[] = Array.from({ length: 38 }, (_, i) => ({ description: `Produkt ${i + 1}`, quantity: 1, net: 10, gross: 10, tax: 0, allowDiscount: true, discount: 0, lineTotalGross: 10, inputMode: "net" }));
    const doc = await buildInvoicePdf({ invoiceId: id(99), data: body.data as Data, items, totals: calculateInvoice(items), logo: null, includePaymentQr: true });
    const bytes = Buffer.from(doc.output("arraybuffer"));
    fs.writeFileSync(path.join(OUT, "manual-invoice-multipage.pdf"), bytes);
    const text = bytes.toString("latin1");
    check("long invoice spans 2 pages", doc.getNumberOfPages() === 2, doc.getNumberOfPages());
    check("footer on every page", (text.match(/Amtsgericht: Landesgericht Ried/g) ?? []).length === 2);
    check("intra-EU note for UID + 0% tax", text.includes("Steuerfreie innergemeinschaftliche Lieferung"));
    check("QR image embedded", /\/Subtype \/Image/.test(text));
  }

  // ───────────────────────────────────────────────
  section("Kassenbuch");
  {
    check("normalizePaymentType", normalizePaymentType("bar") === "Bar" && normalizePaymentType("SUMUP") === "SumUp" && normalizePaymentType("Bar") === "Bar");
    const entries: Entry[] = [
      { id: 1, date: "2026-01-05", invoiceid: "", description: "a", input: 100, output: 0, type: "Bar", endbalance: 0, invoice: false },
      { id: 2, date: "2026-01-05", invoiceid: "", description: "b", input: 50, output: 0, type: "sumup", endbalance: 0, invoice: false },
      { id: 3, date: "2026-02-01", invoiceid: "", description: "c", input: 0, output: 30, type: "bar", endbalance: 0, invoice: false },
    ];
    const meta = calcMeta(entries);
    check("lowercase legacy types counted in Bar/SumUp", meta.bar === 70 && meta.sumup === 50 && meta.total === 120, meta);
    const rec = recalcBalances(entries);
    check("balances newest first", rec.map((e) => e.endbalance).join(",") === "120,150,100", rec.map((e) => e.endbalance));

    const calls: { url: string; init?: RequestInit }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("action=load")) {
        return Response.json([
          { id: 1, date: "2026-01-05", beleg: "R1", descr: "a", income: "100.00", expense: "0.00", payment: "bar", receipt: "Ja" },
          { id: 2, date: "2026-02-01", beleg: "", descr: "b", income: "0.00", expense: "30.50", payment: "sumup", receipt: "Nein" },
        ]);
      }
      if (String(url).includes("action=update") && g.__kbFail) return new Response("boom", { status: 500 });
      return Response.json({ id: 99, ok: true });
    }) as typeof fetch;
    try {
      process.env.KASSENBUCH_API_KEY = "test-key";
      const store = new FakeStore(null);
      reset(store);
      const load = await (await kbLoad({ request: post("api/kassenbuch/load", {}) } as any)).json();
      check("load normalises types + balances", load.success && load.data[0].type === "SumUp" && load.data[1].type === "Bar" && load.data[0].endbalance === 69.5, load.data);
      check("X-Api-Key sent when configured", (calls[0].init?.headers as any)?.["X-Api-Key"] === "test-key");

      await kbUpdate({ request: post("api/kassenbuch/update", { id: 2, date: "2026-02-01", invoiceid: "", description: "b", input: "", output: 30.5, type: "sumup", invoice: true }) } as any);
      const sent = JSON.parse(String(calls[1].init?.body));
      check("update maps fields, empty amount → 0.00, type normalised", sent.id === 2 && sent.income === "0.00" && sent.expense === "30.50" && sent.payment === "SumUp" && sent.receipt === "Ja", sent);

      const noId = await kbUpdate({ request: post("api/kassenbuch/update", { description: "x" }) } as any);
      check("update without id → 400", noId.status === 400);

      g.__kbFail = true;
      const fail = await silence(() => kbUpdate({ request: post("api/kassenbuch/update", { id: 1, input: 1, output: 0 }) } as any));
      check("upstream error → success:false (502)", fail.status === 502 && (await fail.json()).success === false);
      g.__kbFail = false;

      const add = await (await kbAdd({ request: post("api/kassenbuch/add", { date: "2026-03-01", invoiceid: "", description: "", input: 0, output: 0, type: "Bar", invoice: false }) } as any)).json();
      check("add returns API id", add.success && add.data.id === 99);

      g.__mockUnauthenticated = true;
      let threw: unknown = null;
      try { await kbLoad({ request: post("api/kassenbuch/load", {}) } as any); } catch (e) { threw = e; }
      check("unauthenticated request rejected before reaching the PHP API", threw instanceof Response && (threw as Response).status === 401 && calls.length === 4, { calls: calls.length });
    } finally {
      globalThis.fetch = realFetch;
      g.__mockUnauthenticated = false;
    }
  }

  section("Shared formatting");
  {
    check("formatAmount groups and uses comma", formatAmount(1234.5) === "1.234,50" && formatAmount(0) === "0,00" && formatAmount(-0.004) === "0,00" && formatAmount(-1500) === "-1.500,00", [formatAmount(1234.5), formatAmount(-0.004), formatAmount(-1500)]);
    check("formatEuro suffix", formatEuro(9.53) === "9,53 €");
    check("isoToAt / atToIso round-trip", isoToAt("2026-12-01") === "1.12.2026" && atToIso("1.12.2026") === "2026-12-01" && atToIso("29.11.2026") === "2026-11-29" && atToIso("2026-11-29") === "2026-11-29" && atToIso("x") === "");
    check("todayIso uses Austrian date", /^\d{4}-\d{2}-\d{2}$/.test(todayIso()) && todayIso(new Date("2026-12-31T23:30:00Z")) === "2027-01-01", todayIso(new Date("2026-12-31T23:30:00Z")));
  }

  section("Invoice amounts (generator = PDF = Shopify order)");
  {
    check("round2 rounds commercially despite float noise", round2(1.825) === 1.83 && round2(1.005) === 1.01 && round2(0.365) === 0.37 && round2(2.675) === 2.68, [round2(1.825), round2(1.005), round2(0.365), round2(2.675)]);
    const item = (gross: number, quantity = 1, tax = 20, discount = 0): Item => ({ description: "P", quantity, net: gross / (1 + tax / 100), gross, tax, allowDiscount: true, discount, lineTotalGross: 0, inputMode: "gross" });

    const one = calculateInvoice([item(2.19)]);
    check("2,19 gross: net + VAT = gross (1,82 + 0,37)", one.totalNet === 1.82 && one.totalTax === 0.37 && one.totalGross === 2.19 && round2(one.totalNet + one.totalTax) === one.totalGross, one);
    const ten = calculateInvoice([item(2.19, 10)]);
    check("10 × 2,19 = 21,90 (not 21,84)", ten.totalGross === 21.9 && ten.lines[0].unitGross === 2.19, ten);
    const disc = calculateInvoice([item(2.19, 24, 20, 10)]);
    check("discount: unit price rounded first (24 × 1,97 = 47,28)", disc.lines[0].unitGross === 1.97 && disc.totalGross === 47.28, disc);
    const lineMode = priceItem({ ...item(47.3 / 24 / 0.9, 24, 20, 10) });
    check("typed line total that isn't unit × qty is adjusted to one", lineMode.lineGross === 47.28 && lineMode.unitGross === 1.97, lineMode);

    const mixed = calculateInvoice([item(2.19), item(4.9), item(0.25, 1, 0), item(10, 1, 10)]);
    const lineTax20 = round2(mixed.lines[0].lineTax + mixed.lines[1].lineTax);
    const rate20 = mixed.byRate.find((r) => r.rate === 20)!;
    check("VAT per rate, highest first", JSON.stringify(mixed.byRate.map((r) => r.rate)) === "[20,10,0]", mixed.byRate);
    check("20 % VAT from the rate total (7,09 → 1,18)", rate20.tax === 1.18, rate20);
    check("line VAT adds up to the rate's VAT", lineTax20 === rate20.tax, { lineTax20, rate: rate20.tax });
    check("totals add up exactly", round2(mixed.totalNet + mixed.totalTax) === mixed.totalGross && mixed.totalGross === 17.34, mixed);
    check("no discount when the position doesn't allow it", priceItem({ ...item(10), allowDiscount: false, discount: 50 }).lineGross === 10);

    // Shopify order: same amounts, gross prices, payment = order total.
    const store = new FakeStore(id(60));
    reset(store);
    const body = manualBody({ paymenttype: "Bar" });
    body.items = [
      { description: "Produkt", quantity: 10, net: 1.825, gross: 2.19, tax: 20, allowDiscount: true, discount: 0, lineTotalGross: 21.9, inputMode: "gross" },
      { description: "Rabattiert", quantity: 24, net: 1.825, gross: 2.19, tax: 20, allowDiscount: true, discount: 10, lineTotalGross: 47.28, inputMode: "gross" },
      { description: "Pfand", quantity: 24, net: 0.25, gross: 0.25, tax: 0, allowDiscount: false, discount: 0, lineTotalGross: 6, inputMode: "net" },
    ];
    const res = await silence(() => orderCreateAction({ request: post("api/order/create", body) } as any));
    const input = store.createdOrderInputs.at(-1);
    const shopifyTotal = round2(input.lineItems.reduce((s: number, li: any) => s + Number(li.priceSet.shopMoney.amount) * li.quantity, 0));
    const shopifyTax = round2(input.lineItems.reduce((s: number, li: any) => s + (li.taxLines ?? []).reduce((t: number, tl: any) => t + Number(tl.priceSet.shopMoney.amount), 0), 0));
    const expected = calculateInvoice(body.items as Item[]);
    check("order created", res.status === 200, res.status);
    check("order uses gross prices (taxesIncluded)", input.taxesIncluded === true && input.lineItems[0].priceSet.shopMoney.amount === "2.19" && input.lineItems[1].priceSet.shopMoney.amount === "1.97", input.lineItems.map((l: any) => l.priceSet.shopMoney.amount));
    check("Shopify order total = invoice total", shopifyTotal === expected.totalGross && shopifyTotal === 75.18, { shopifyTotal, invoice: expected.totalGross });
    check("Shopify VAT = invoice VAT", shopifyTax === expected.totalTax, { shopifyTax, invoice: expected.totalTax });
    check("payment = order total (no cent over/under)", input.transactions[0].amountSet.shopMoney.amount === "75.18", input.transactions[0].amountSet.shopMoney.amount);
    check("untaxed line has no tax line", input.lineItems[2].taxable === false && !input.lineItems[2].taxLines);
    check("invoice fields stored for re-download", ["invoice_date", "payment_type", "customer_uid", "reference", "hint"].every((k) => input.customAttributes.some((a: any) => a.key === k && typeof a.value === "string")));

    // Malformed requests are rejected before a number is allocated.
    const before = store.counter;
    const badItem = await silence(() => orderCreateAction({ request: post("api/order/create", { ...manualBody(), items: [{ quantity: 1 }] }) } as any));
    const noName = await silence(() => orderCreateAction({ request: post("api/order/create", { ...manualBody(), data: { invoiceDate: "1.1.2026" } }) } as any));
    check("malformed item / missing recipient → 400, no number used", badItem.status === 400 && noName.status === 400 && store.counter === before, { a: badItem.status, b: noName.status, counter: store.counter });
    const oldClient = await silence(() => orderCreateAction({ request: post("api/order/create", { ...manualBody(), totals: { totalNet: 1, discount: 0, with20: 0, with0: 0, totalGross: 1 } }) } as any));
    check("client totals are ignored (older page still works)", oldClient.status === 200 && store.createdOrderInputs.at(-1).transactions[0].amountSet.shopMoney.amount === "4.38");
  }

  section("Customers on generated orders");
  {
    const store = new FakeStore(id(800));
    reset(store);
    store.customers.set("stamm@example.com", "gid://shopify/Customer/42");
    const createWith = async (customerEmail: string, customerName = "Muster GmbH") => {
      const res = await silence(() => orderCreateAction({ request: post("api/order/create", manualBody({ customerEmail, customerName })) } as any));
      return { status: res.status, input: store.createdOrderInputs.at(-1) };
    };

    const none = await createWith("");
    check("no email → no customer (no duplicates)", none.status === 200 && none.input.customer === undefined, none.input.customer);
    const known = await createWith(" stamm@example.com ");
    check("existing customer → linked, never renamed", known.status === 200 && known.input.customer?.toAssociate?.id === "gid://shopify/Customer/42" && !known.input.customer?.toUpsert, known.input.customer);
    const fresh = await createWith("neu@example.com", "Erika Mustermann");
    check("new email → new customer with the invoice name", fresh.status === 200 && JSON.stringify(fresh.input.customer) === JSON.stringify({ toUpsert: { email: "neu@example.com", firstName: "Erika", lastName: "Mustermann" } }), fresh.input.customer);
    const ordersBefore = store.createdOrderInputs.length;
    const counterBefore = store.counter;
    const badMail = await silence(() => orderCreateAction({ request: post("api/order/create", manualBody({ customerEmail: "kunde@example" })) } as any));
    const badBody = await badMail.json();
    check("invalid email → 400 before any number is used", badMail.status === 400 && /ungültig/.test(badBody.errors?.[0]?.message) && store.createdOrderInputs.length === ordersBefore && store.counter === counterBefore, { status: badMail.status, badBody });
  }

  section("Invoice PDF downloaded again");
  {
    const store = new FakeStore(id(70));
    reset(store);
    const base = {
      name: "#1042",
      processedAt: "2026-11-15T10:00:00Z",
      email: "firma@example.com",
      taxesIncluded: true,
      displayFinancialStatus: "PAID",
      customer: null,
      billingAddress: { firstName: "Muster", lastName: "GmbH", company: null, address1: "Hauptstraße 1", address2: null, zip: "4020", city: "Linz", country: "Austria" },
      lineItems: { nodes: [{ name: "Produkt", quantity: 10, taxable: true, originalTotalSet: { shopMoney: { amount: "21.90" } }, totalDiscountSet: { shopMoney: { amount: "0.00" } }, taxLines: [{ ratePercentage: 20 }] }] },
      shippingLines: { nodes: [] },
      taxLines: [{ ratePercentage: 20, priceSet: { shopMoney: { amount: "3.65" } } }],
      totalPriceSet: { shopMoney: { amount: "21.90" } },
      totalTaxSet: { shopMoney: { amount: "3.65" } },
    };
    const attrs = [
      { key: "invoice_id", value: id(3) },
      { key: "order_number", value: "M-77" },
      { key: "invoice_date", value: "29.11.2026" },
      { key: "delivery_date", value: "27.11.2026" },
      { key: "payment_type", value: "Überweisung" },
      { key: "customer_number", value: "K-5" },
      { key: "reference", value: "REF-9" },
      { key: "customer_uid", value: "ATU12345678" },
      { key: "hint", value: "Eigener Hinweis XYZ" },
    ];
    store.addOrder({ id: "gid://shopify/Order/601", sourceName: "pumpshot-invoice", metafield: id(3), details: { ...base, customAttributes: attrs } });
    store.addOrder({ id: "gid://shopify/Order/602", sourceName: "web", metafield: "2026\u201300181", details: { ...base, customAttributes: attrs } });

    const pdfText = async (orderId: string) => {
      const res = await silence(() => pdfAction({ request: post("api/invoicepdf/get", { order_id: orderId }) } as any));
      return { res, text: Buffer.from(await res.arrayBuffer()).toString("latin1") };
    };
    const gen = await pdfText("gid://shopify/Order/601");
    for (const s of ["RECHNUNGSDATUM: 29.11.2026", "LIEFERDATUM: 27.11.2026", "ZAHLUNGSART: \xdcberweisung", "UID: ATU12345678", "REFERENZ: REF-9", "IHRE KUNDENNUMMER: K-5", "Eigener Hinweis XYZ", "Rechnung zur Bestellung M-77", "21,90 \x80", "3,65 \x80", "18,25 \x80"]) {
      check(`generator order again: "${s.replace("\x80", "€").replace("\xdc", "Ü")}"`, gen.text.includes(s));
    }

    const web = await pdfText("gid://shopify/Order/602");
    check("Shopify order: order date, not download date", web.text.includes("RECHNUNGSDATUM: 15.11.2026") && web.text.includes("LIEFERDATUM: 15.11.2026"));
    check("Shopify order: order name instead of numeric id", web.text.includes("Rechnung zur Bestellung #1042"));
    check("Shopify order: custom attributes of other apps are ignored", !web.text.includes("REF-9") && !web.text.includes("ATU12345678") && web.text.includes("ZAHLUNGSART: Onlinezahlung"));
    check("non-Latin-1 invoice number: 200, encoded header", web.res.status === 200 && web.res.headers.get("x-invoice-id") === encodeURIComponent("2026\u201300181") && decodeURIComponent(web.res.headers.get("x-invoice-id")!) === "2026\u201300181", { status: web.res.status, h: web.res.headers.get("x-invoice-id") });
    check("non-Latin-1 invoice number: RFC 5987 filename", web.res.headers.get("content-disposition") === `attachment; filename="Rechnung_2026_00181.pdf"; filename*=UTF-8''${encodeURIComponent("Rechnung_2026\u201300181.pdf")}`, web.res.headers.get("content-disposition"));
  }

  section("Expiring offline token migration");
  {
    const quiet = console.error;
    const errors: unknown[][] = [];
    console.error = (...a: unknown[]) => { errors.push(a); };
    const logs = console.log;
    const stored: any[] = [];
    const calls: { url: string; body: any }[] = [];
    let reply: { status: number; body: any } = {
      status: 200,
      body: { access_token: "shpat_new", scope: "write_orders", expires_in: 3600, refresh_token: "shprt_r", refresh_token_expires_in: 7776000 },
    };
    const fakeFetch = (async (url: string, init: any) => {
      calls.push({ url, body: JSON.parse(init.body) });
      await new Promise((r) => setTimeout(r, 5));
      return { ok: reply.status < 300, status: reply.status, json: async () => reply.body } as any;
    }) as unknown as typeof fetch;
    let rows = [{ id: "offline_shop.myshopify.com", shop: "shop.myshopify.com", state: "", accessToken: "shpat_old" }];
    let failStore = false;
    let failFind = false;
    const make = () =>
      createExpiringTokenMigration({
        apiKey: "key",
        apiSecretKey: "secret",
        fetch: fakeFetch,
        storage: { storeSession: async (s) => { if (failStore) throw new Error("db locked"); stored.push(s); return true; } },
        findNonExpiring: async () => { if (failFind) throw new Error("db down"); return rows; },
      });

    console.log = () => {};
    const migrate = make();
    const t0 = Date.now();
    await Promise.all([migrate(), migrate(), migrate()]);
    console.log = logs;
    const body = calls[0]?.body ?? {};
    check("concurrent first requests exchange the token once", calls.length === 1, calls.length);
    check("token exchange goes to the shop's OAuth endpoint", calls[0]?.url === "https://shop.myshopify.com/admin/oauth/access_token", calls[0]?.url);
    check("request asks for an expiring offline token",
      body.grant_type === "urn:ietf:params:oauth:grant-type:token-exchange" &&
      body.subject_token === "shpat_old" &&
      body.subject_token_type === "urn:shopify:params:oauth:token-type:offline-access-token" &&
      body.requested_token_type === "urn:shopify:params:oauth:token-type:offline-access-token" &&
      body.expiring === "1" && body.client_id === "key" && body.client_secret === "secret", body);
    const s = stored[0];
    check("new session keeps id/shop and is offline", s?.id === "offline_shop.myshopify.com" && s?.shop === "shop.myshopify.com" && s?.isOnline === false && s?.accessToken === "shpat_new", s);
    check("expiry and refresh token are stored",
      s?.expires instanceof Date && Math.abs(s.expires.getTime() - (t0 + 3600_000)) < 5000 &&
      s?.refreshToken === "shprt_r" && Math.abs(s.refreshTokenExpires.getTime() - (t0 + 7776000_000)) < 5000, s);
    await migrate();
    check("runs only once per process", calls.length === 1, calls.length);

    // Shopify rejects the exchange: nothing stored, no exception, retried after 5 minutes.
    calls.length = 0; stored.length = 0; errors.length = 0;
    reply = { status: 400, body: { error: "invalid_subject_token" } };
    const m2 = make();
    let threw = false;
    try { await m2(); } catch { threw = true; }
    check("rejected exchange does not throw or store", !threw && stored.length === 0 && errors.length > 0, { threw, stored: stored.length });
    await m2();
    check("no retry within the back-off", calls.length === 1, calls.length);
    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60 * 1000;
    reply = { status: 200, body: { access_token: "shpat_2", scope: "write_orders", expires_in: 3600, refresh_token: "r2", refresh_token_expires_in: 100 } };
    console.log = () => {};
    await m2();
    console.log = logs;
    Date.now = realNow;
    check("retries after the back-off and succeeds", calls.length === 2 && stored[0]?.accessToken === "shpat_2", { calls: calls.length });

    // Response without expires_in (not an expiring token) is not stored.
    calls.length = 0; stored.length = 0;
    reply = { status: 200, body: { access_token: "shpat_x", scope: "write_orders" } };
    await make()();
    check("non-expiring response is ignored", calls.length === 1 && stored.length === 0, { stored: stored.length });

    // Storage failure and lookup failure never throw.
    calls.length = 0; stored.length = 0; errors.length = 0;
    reply = { status: 200, body: { access_token: "shpat_y", expires_in: 3600 } };
    failStore = true;
    threw = false;
    try { await make()(); } catch { threw = true; }
    failStore = false;
    check("storage failure is logged, not thrown", !threw && errors.some((e) => String(e[0]).includes("could not store")), errors.map((e) => String(e[0])));
    failFind = true;
    threw = false;
    try { await make()(); } catch { threw = true; }
    failFind = false;
    check("lookup failure is logged, not thrown", !threw && calls.length === 1, calls.length);

    // Nothing to migrate (fresh install or already migrated).
    rows = [];
    calls.length = 0;
    await make()();
    check("no stored non-expiring session: no request", calls.length === 0);
    rows = [{ id: "offline_x", shop: "evil.example.com/x?", state: "", accessToken: "t" }];
    errors.length = 0;
    await make()();
    check("foreign shop domain is never contacted", calls.length === 0 && errors.length > 0, calls);
    console.error = quiet;
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
