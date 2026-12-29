import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import sizeOf from "image-size";
import fs from "fs/promises";
import path from "path";
import {
  INVOICE_KEY,
  INVOICE_NAMESPACE,
  InvoiceCounterError,
  assignInvoiceIdToOrder,
} from "../invoice-number.server";
import { buildInvoicePdf, type PdfImage } from "../lib/invoice-pdf";
import { COMPANY, COMPANY_ADDRESS } from "../lib/company";
import { PAYMENT_TYPES, buildHint, formatInvoiceDate, type PaymentType } from "../lib/invoice-hints";
import { normalizeRate, round2 } from "../lib/invoice-math";

const EXTENSION_ORIGIN = "https://extensions.shopifycdn.com";

let cachedLogo: PdfImage | null = null;

async function getLogo(): Promise<PdfImage | null> {
  if (cachedLogo) return cachedLogo;

  try {
    const logoPath = path.join(process.cwd(), "public", "logo.png");
    const logoBuffer = await fs.readFile(logoPath);
    const dimensions = sizeOf(logoBuffer);

    cachedLogo = {
      data: `data:image/png;base64,${logoBuffer.toString("base64")}`,
      width: dimensions.width,
      height: dimensions.height,
    };
    return cachedLogo;
  } catch (error) {
    console.error("Failed to load logo:", error);
    return null;
  }
}

// ────────────────────────────────────────────────────────
//  Order data
// ────────────────────────────────────────────────────────

interface Money {
  shopMoney: { amount: string };
}

interface TaxLine {
  ratePercentage: number | null;
}

interface Address {
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  address1: string | null;
  address2: string | null;
  zip: string | null;
  city: string | null;
  country: string | null;
}

interface InvoiceOrder {
  id: string;
  name: string;
  processedAt: string | null;
  sourceName: string | null;
  email: string | null;
  taxesIncluded: boolean;
  displayFinancialStatus: string | null;
  customAttributes: { key: string; value: string | null }[];
  metafield: { value: string } | null;
  customer: {
    id: string;
    firstName: string | null;
    lastName: string | null;
    defaultEmailAddress: { emailAddress: string | null } | null;
    defaultAddress: Address | null;
  } | null;
  billingAddress: Address | null;
  lineItems: {
    nodes: {
      name: string | null;
      quantity: number;
      taxable: boolean;
      originalTotalSet: Money;
      totalDiscountSet: Money | null;
      taxLines: TaxLine[];
    }[];
  };
  shippingLines: {
    nodes: {
      originalPriceSet: Money;
      discountedPriceSet: Money | null;
      taxLines: TaxLine[];
    }[];
  };
  /** VAT per rate (Shopify may list a rate more than once). */
  taxLines: { ratePercentage: number | null; priceSet: Money }[];
  totalPriceSet: Money;
  totalTaxSet: Money | null;
}

const ADDRESS_FIELDS = `
  firstName
  lastName
  company
  address1
  address2
  zip
  city
  country
`;

const INVOICE_ORDER_QUERY = `#graphql
  query InvoiceOrder($id: ID!, $ns: String!, $key: String!) {
    order(id: $id) {
      id
      name
      processedAt
      sourceName
      email
      taxesIncluded
      displayFinancialStatus
      customAttributes { key value }
      metafield(namespace: $ns, key: $key) {
        value
      }
      customer {
        id
        firstName
        lastName
        defaultEmailAddress { emailAddress }
        defaultAddress { ${ADDRESS_FIELDS} }
      }
      billingAddress { ${ADDRESS_FIELDS} }
      lineItems(first: 250) {
        nodes {
          name
          quantity
          taxable
          originalTotalSet { shopMoney { amount } }
          totalDiscountSet { shopMoney { amount } }
          taxLines(first: 10) { ratePercentage }
        }
      }
      shippingLines(first: 10) {
        nodes {
          originalPriceSet { shopMoney { amount } }
          discountedPriceSet { shopMoney { amount } }
          taxLines { ratePercentage }
        }
      }
      taxLines { ratePercentage priceSet { shopMoney { amount } } }
      totalPriceSet { shopMoney { amount } }
      totalTaxSet { shopMoney { amount } }
    }
  }
`;

async function fetchOrder(admin: AdminApiContext, orderId: string): Promise<InvoiceOrder | null> {
  const response = await admin.graphql(INVOICE_ORDER_QUERY, {
    variables: { id: orderId, ns: INVOICE_NAMESPACE, key: INVOICE_KEY },
  });
  const json = await response.json();
  return json.data?.order ?? null;
}

const amountOf = (money: Money | null | undefined): number =>
  Number(money?.shopMoney?.amount) || 0;

const ratePercentOf = (taxLines: TaxLine[] | undefined): number =>
  (taxLines ?? []).reduce((sum, t) => sum + (Number(t.ratePercentage) || 0), 0);

const personName = (a: { firstName: string | null; lastName: string | null } | null | undefined) =>
  [a?.firstName, a?.lastName].filter(Boolean).join(" ");

function buildItems(order: InvoiceOrder): Item[] {
  const items: Item[] = order.lineItems.nodes.map((li) => {
    const quantity = Number(li.quantity) || 0;
    const ratePct = li.taxable ? ratePercentOf(li.taxLines) : 0;
    const factor = 1 + ratePct / 100;
    // Shopify amounts are gross when taxes are included, otherwise net.
    const toGross = (amount: number) => (order.taxesIncluded ? amount : amount * factor);

    const original = amountOf(li.originalTotalSet);
    const discount = amountOf(li.totalDiscountSet);
    const unitGross = toGross(original) / (quantity || 1);

    return {
      description: li.name || "No name provided!",
      quantity,
      net: unitGross / factor,
      gross: unitGross,
      tax: ratePct,
      allowDiscount: true,
      discount: original > 0 ? (discount / original) * 100 : 0,
      lineTotalGross: toGross(original - discount),
      inputMode: "none",
    };
  });

  for (const sl of order.shippingLines.nodes) {
    const ratePct = ratePercentOf(sl.taxLines);
    const factor = 1 + ratePct / 100;
    const toGross = (amount: number) => (order.taxesIncluded ? amount : amount * factor);

    const original = amountOf(sl.originalPriceSet);
    const discounted = sl.discountedPriceSet ? amountOf(sl.discountedPriceSet) : original;
    const gross = toGross(original);

    items.push({
      description: "Versand",
      quantity: 1,
      net: gross / factor,
      gross,
      tax: ratePct,
      allowDiscount: false,
      discount: original > 0 ? ((original - discounted) / original) * 100 : 0,
      lineTotalGross: toGross(discounted),
      inputMode: "none",
    });
  }

  return items;
}

function buildTotals(order: InvoiceOrder, items: Item[]): Total {
  const totalGross = amountOf(order.totalPriceSet);
  const totalTax = amountOf(order.totalTaxSet);

  const taxByRate = new Map<number, number>();
  for (const line of order.taxLines ?? []) {
    const rate = normalizeRate(Number(line.ratePercentage));
    taxByRate.set(rate, (taxByRate.get(rate) ?? 0) + amountOf(line.priceSet));
  }
  // Untaxed positions (e.g. Pfand) show up as a 0 % row, as on invoices from the generator.
  if (items.some((item) => item.tax === 0) && !taxByRate.has(0)) taxByRate.set(0, 0);

  return {
    totalNet: round2(totalGross - totalTax),
    totalTax,
    totalGross,
    byRate: [...taxByRate]
      .map(([rate, tax]) => ({ rate, tax: round2(tax) }))
      .sort((a, b) => b.rate - a.rate),
  };
}

const PAID_STATUSES = new Set(["PAID", "AUTHORIZED", "PARTIALLY_REFUNDED", "REFUNDED"]);

function isPaymentType(value: string): value is PaymentType {
  return (PAYMENT_TYPES as readonly string[]).includes(value);
}

function buildData(order: InvoiceOrder): Data {
  const customer = order.customer;
  // Orders from the invoice generator carry the invoice's own fields as custom attributes, so
  // downloading the invoice again reproduces it (dates, UID, reference, payment type, hint).
  const fromGenerator = order.sourceName === "pumpshot-invoice";
  const attributes = new Map(
    (order.customAttributes ?? []).map(({ key, value }) => [key, (value ?? "").trim()]),
  );
  const attribute = (key: string) => (fromGenerator ? (attributes.get(key) ?? "") : "");
  const address = order.billingAddress ?? customer?.defaultAddress ?? null;

  const customerName =
    personName(order.billingAddress) ||
    personName(customer) ||
    address?.company ||
    "No name provided!";

  const customerAddress =
    `${address?.address1 || "No address provided!"} ${address?.address2 || ""}`.trim() +
    "\n" +
    `${address?.zip || "No zip code provided!"} ${address?.city || "No city provided!"}` +
    "\n" +
    (address?.country || "No country provided!");

  const storedPayment = attribute("payment_type");
  const paymenttype: PaymentType = isPaymentType(storedPayment)
    ? storedPayment
    : PAID_STATUSES.has(order.displayFinancialStatus ?? "")
      ? "Onlinezahlung"
      : "Offen";

  // The order date, not the download date: the same invoice must look the same every time.
  const orderDate = formatInvoiceDate(order.processedAt ? new Date(order.processedAt) : new Date());
  const invoiceDate = attribute("invoice_date") || orderDate;

  return {
    orderNumber: fromGenerator ? attribute("order_number") : order.name,
    invoiceDate,
    deliveryDate: attribute("delivery_date") || invoiceDate,
    paymenttype,
    customerNumber: fromGenerator
      ? attribute("customer_number")
      : customer?.id
        ? (customer.id.split("/").pop() ?? "")
        : "No id provided!",
    refrence: attribute("reference"),
    contactPerson: COMPANY.contactPerson,
    email: COMPANY.email,
    customerEmail: order.email || customer?.defaultEmailAddress?.emailAddress || "",
    customerName,
    customerAddress,
    customerUID: attribute("customer_uid"),
    company: COMPANY.name,
    companyAddress: COMPANY_ADDRESS,
    companyUID: COMPANY.uid,
    hint: attribute("hint") || buildHint(paymenttype),
  };
}

const errorResponse = (message: string, status: number) =>
  Response.json(
    { error: message },
    { status, headers: { "Access-Control-Allow-Origin": EXTENSION_ORIGIN } },
  );

// ────────────────────────────────────────────────────────
//  Action
// ────────────────────────────────────────────────────────

export const action = async ({ request }: { request: Request }) => {
  const { admin } = await authenticate.admin(request);

  const body = await request.json().catch(() => null);
  const orderId = body?.order_id;
  if (typeof orderId !== "string" || !orderId.startsWith("gid://shopify/Order/")) {
    return errorResponse("order_id must be an order GID", 400);
  }

  const order = await fetchOrder(admin, orderId);
  if (!order) {
    return errorResponse("Bestellung nicht gefunden.", 404);
  }

  let invoiceId = order.metafield?.value || null;
  if (!invoiceId) {
    if (order.sourceName === "pos") {
      return errorResponse("POS-Bestellungen erhalten keine Rechnungsnummer.", 409);
    }
    // The orders/create webhook missed this order (e.g. no session at the time): assign now.
    try {
      invoiceId = await assignInvoiceIdToOrder(admin, orderId);
    } catch (err) {
      if (err instanceof InvoiceCounterError) return errorResponse(err.message, 409);
      throw err;
    }
    console.log(`[invoice] assigned missing invoice id ${invoiceId} to ${orderId}`);
  }

  const items = buildItems(order);
  const doc = await buildInvoicePdf({
    invoiceId,
    data: buildData(order),
    items,
    totals: buildTotals(order, items),
    logo: await getLogo(),
    includePaymentQr: false,
  });

  // Header values must be Latin-1: a hand-edited number with e.g. an en dash would otherwise
  // make the response itself throw. The client decodes X-Invoice-Id again.
  const fileName = `Rechnung_${invoiceId}.pdf`;
  const asciiFileName = fileName.replace(/[^\x20-\x7E]|["\\]/g, "_");
  return new Response(Buffer.from(doc.output("arraybuffer")), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition":
        asciiFileName === fileName
          ? `attachment; filename="${fileName}"`
          : `attachment; filename="${asciiFileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      "Access-Control-Allow-Origin": EXTENSION_ORIGIN,
      "Access-Control-Expose-Headers": "X-Invoice-Id",
      "X-Invoice-Id": encodeURIComponent(invoiceId),
    },
  });
};
