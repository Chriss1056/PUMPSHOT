import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import {
  INVOICE_KEY,
  INVOICE_NAMESPACE,
  createOrderWithInvoiceId,
} from "../invoice-number.server";

// ——— Helpers ———

function moneyBag(amount: number, currencyCode: string) {
  const m = { amount: amount.toFixed(2), currencyCode };
  return { shopMoney: m, presentmentMoney: m };
}

function parseAddress(customerName: string, customerAddress: string) {
  const lines = customerAddress
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const nameParts = customerName.trim().split(/\s+/);

  const address1 = lines[0] || "";
  const cityLine = lines[1] || "";
  const countryLine = (lines[2] || "").toLowerCase().trim();

  const zipMatch = cityLine.match(/^(\d{4,5})\s+(.+)$/);

  const countryMap: Record<string, string> = {
    österreich: "AT",
    austria: "AT",
    deutschland: "DE",
    germany: "DE",
    schweiz: "CH",
    switzerland: "CH",
    italien: "IT",
    italy: "IT",
    frankreich: "FR",
    france: "FR",
    niederlande: "NL",
    netherlands: "NL",
    spanien: "ES",
    spain: "ES",
    tschechien: "CZ",
    "czech republic": "CZ",
    czechia: "CZ",
    ungarn: "HU",
    hungary: "HU",
    slowenien: "SI",
    slovenia: "SI",
    slowakei: "SK",
    slovakia: "SK",
    polen: "PL",
    poland: "PL",
    belgien: "BE",
    belgium: "BE",
    luxemburg: "LU",
    luxembourg: "LU",
    dänemark: "DK",
    denmark: "DK",
    schweden: "SE",
    sweden: "SE",
    norwegen: "NO",
    norway: "NO",
    finnland: "FI",
    finland: "FI",
    portugal: "PT",
    griechenland: "GR",
    greece: "GR",
    irland: "IE",
    ireland: "IE",
    kroatien: "HR",
    croatia: "HR",
    rumänien: "RO",
    romania: "RO",
    bulgarien: "BG",
    bulgaria: "BG",
  };

  const resolved = countryMap[countryLine];

  if (!resolved && countryLine.length > 0) {
    console.warn(
      `Unknown country "${countryLine}" in address for "${customerName}". Falling back to "AT".`,
    );
  }

  return {
    firstName: nameParts[0] || "",
    lastName: nameParts.slice(1).join(" ") || "",
    address1,
    zip: zipMatch?.[1] || "",
    city: zipMatch?.[2] || cityLine,
    countryCode: resolved || "AT",
  };
}

function parseDate(input: string): string {
  // Already ISO format (YYYY-MM-DD or full ISO string)
  if (/^\d{4}-\d{2}-\d{2}/.test(input)) {
    const d = new Date(input);
    if (!isNaN(d.getTime())) return d.toISOString();
  }

  // European format: DD.MM.YYYY or DD/MM/YYYY or DD-MM-YYYY
  const match = input.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (match) {
    const [, day, month, year] = match;
    const d = new Date(`${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}T00:00:00Z`);
    if (!isNaN(d.getTime())) return d.toISOString();
  }

  console.warn(`Could not parse date "${input}", falling back to now.`);
  return new Date().toISOString();
}

function mapFinancialStatus(paymentType: string): "PAID" | "PENDING" {
  const paidTypes = ["onlinezahlung", "bar", "sumup"];
  return paidTypes.includes(paymentType.toLowerCase()) ? "PAID" : "PENDING";
}

function mapGateway(paymentType: string): string {
  const map: Record<string, string> = {
    onlinezahlung: "shopify_payments",
    bar: "cash",
    sumup: "sumup",
  };
  return map[paymentType.toLowerCase()] || "manual";
}

function buildOrderInput(
  items: Item[],
  totals: Total,
  data: Data,
  invoiceId: string,
  shopCurrency: string,
) {
  const nameParts = data.customerName.trim().split(/\s+/);

  const lineItems = items.map((item) => {
    const discountFactor =
      item.allowDiscount && item.discount > 0
        ? 1 - item.discount / 100
        : 1;

    const effectiveUnitNet = +(item.net * discountFactor).toFixed(2);
    const taxRate = item.tax / 100;
    const lineNetTotal = +(effectiveUnitNet * item.quantity).toFixed(2);
    const lineTaxTotal = +(lineNetTotal * taxRate).toFixed(2);

    const computedLineGross = +(lineNetTotal + lineTaxTotal).toFixed(2);
    if (Math.abs(computedLineGross - item.lineTotalGross) > 0.02) {
      console.warn(
        `Line total mismatch for "${item.description}": ` +
          `computed ${computedLineGross} vs expected ${item.lineTotalGross}`,
      );
    }

    return {
      title: item.description,
      quantity: item.quantity,
      priceSet: moneyBag(effectiveUnitNet, shopCurrency),
      requiresShipping: false,
      taxable: item.tax > 0,
      ...(item.tax > 0 && {
        taxLines: [
          {
            title: `USt. ${item.tax}%`,
            rate: taxRate,
            priceSet: moneyBag(lineTaxTotal, shopCurrency),
          },
        ],
      }),
    };
  });

  const financialStatus = mapFinancialStatus(data.paymenttype);

  const transactions =
    financialStatus === "PAID"
      ? [
          {
            kind: "SALE" as const,
            status: "SUCCESS" as const,
            gateway: mapGateway(data.paymenttype),
            amountSet: moneyBag(totals.totalGross, shopCurrency),
          },
        ]
      : [];
      
  const trimmedEmail = data.customerEmail?.trim() || undefined;

  return {
    sourceName: "pumpshot-invoice",
    processedAt: parseDate(data.invoiceDate),
    currency: shopCurrency,
    taxesIncluded: false,
    financialStatus,

    lineItems,
    ...(transactions.length > 0 && { transactions }),
    
    email: trimmedEmail,

    tags: ["generated-order", `invoice_id_${invoiceId}`],

    customAttributes: [
      { key: "invoice_id", value: invoiceId },
      { key: "order_number", value: data.orderNumber },
      { key: "invoice_date", value: data.invoiceDate },
      { key: "delivery_date", value: data.deliveryDate },
      { key: "payment_type", value: data.paymenttype },
      { key: "customer_number", value: data.customerNumber },
      { key: "reference", value: data.refrence },
      { key: "customer_uid", value: data.customerUID },
      { key: "hint", value: data.hint },
    ],

    metafields: [
      {
        namespace: INVOICE_NAMESPACE,
        key: INVOICE_KEY,
        value: invoiceId,
        type: "single_line_text_field",
      },
    ],

    customer: {
      toUpsert: {
        firstName: nameParts[0] || "",
        lastName: nameParts.slice(1).join(" ") || "",
        email: data.customerEmail?.trim() || undefined,
      },
    },

    billingAddress: parseAddress(data.customerName, data.customerAddress),
  };
}

// ——— Queries & Mutations ———

const SHOP_CURRENCY_QUERY = `#graphql
  query shopCurrency {
    shop {
      currencyCode
    }
  }
`;

const ORDER_CREATE_MUTATION = `#graphql
  mutation orderCreate($order: OrderCreateOrderInput!) {
    orderCreate(order: $order) {
      order {
        id
        name
        customer {
          id
          firstName
          lastName
          defaultEmailAddress {
            emailAddress
          }
        }
        metafield(namespace: "pumpshot", key: "invoice_id") {
          id
          namespace
          key
          value
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

// ——— Helpers for JSON responses ———

function jsonResponse(body: object, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ——— Action ———

interface UserError {
  field?: string[] | string | null;
  message: string;
}

export async function action({ request }: ActionFunctionArgs) {
  const { admin } = await authenticate.admin(request);
  const body = await request.json().catch(() => null);

  // The invoice number is allocated here on the server; a client-supplied one is ignored.
  const { items, totals, data } = (body ?? {}) as {
    items?: Item[];
    totals?: Total;
    data?: Data;
  };

  if (!Array.isArray(items) || items.length === 0 || !totals || !data) {
    return jsonResponse(
      {
        success: false,
        errors: [{ field: "items", message: "Mindestens eine Position ist erforderlich." }],
      },
      400,
    );
  }

  try {
    const shopRes = await admin.graphql(SHOP_CURRENCY_QUERY);
    const shopResult = await shopRes.json();
    const shopCurrency: string =
      shopResult.data?.shop?.currencyCode ?? "EUR";

    const { invoiceId, created, result } = await createOrderWithInvoiceId(
      admin,
      async (allocatedId) => {
        const orderInput = buildOrderInput(items, totals, data, allocatedId, shopCurrency);
        const response = await admin.graphql(ORDER_CREATE_MUTATION, {
          variables: { order: orderInput },
        });
        const json = await response.json();
        const userErrors: UserError[] = json.data?.orderCreate?.userErrors ?? [];
        const order = json.data?.orderCreate?.order ?? null;
        return {
          created: userErrors.length === 0 && order !== null,
          result: { order, userErrors },
        };
      },
    );

    if (!created) {
      const errors = result.userErrors.length
        ? result.userErrors
        : [{ field: "general", message: "Shopify hat keine Bestellung angelegt." }];
      return jsonResponse({ success: false, errors }, 422);
    }

    return jsonResponse({ success: true, invoiceId, order: result.order });
  } catch (err: unknown) {
    console.error("orderCreate failed:", err);
    const message = err instanceof Error ? err.message : "Unknown error";
    return jsonResponse(
      {
        success: false,
        errors: [{ field: "general", message }],
      },
      500,
    );
  }
}