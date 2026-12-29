import type { ActionFunctionArgs } from "react-router";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  INVOICE_KEY,
  INVOICE_NAMESPACE,
  InvoiceCounterError,
  createOrderWithInvoiceId,
} from "../invoice-number.server";
import { calculateInvoice, normalizeRate } from "../lib/invoice-math";

// ——— Helpers ———

/** A text field from the request body ("" when missing or not a string). */
const text = (value: unknown): string => (typeof value === "string" ? value : "");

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

/**
 * How the order gets its customer:
 * - existing customer with this email → linked as is (name and data are never overwritten),
 * - new email → a new customer is created with the invoice name,
 * - no email → no customer (Shopify can't tell people apart without one; every invoice would
 *   create another duplicate). The name and address are still on the order's billing address.
 */
type CustomerLink = { existingId: string } | { newEmail: string } | null;

function customerInput(link: CustomerLink, nameParts: string[]) {
  if (!link) return {};
  if ("existingId" in link) return { customer: { toAssociate: { id: link.existingId } } };
  return {
    customer: {
      toUpsert: {
        email: link.newEmail,
        firstName: nameParts[0] || "",
        lastName: nameParts.slice(1).join(" ") || "",
      },
    },
  };
}

function buildOrderInput(
  items: Item[],
  data: Data,
  invoiceId: string,
  shopCurrency: string,
  customer: CustomerLink,
) {
  const customerName = text(data.customerName);
  const nameParts = customerName.trim().split(/\s+/);
  const paymentType = text(data.paymenttype);

  // The same amounts as the generator's totals and PDF: gross unit prices in whole cents, VAT
  // per rate spread over the lines. With taxesIncluded the order total is exactly the sum of
  // the line totals, so it matches the invoice and the payment to the cent.
  const amounts = calculateInvoice(items);

  const lineItems = items.map((item, index) => {
    const { quantity, unitGross, lineGross, lineTax } = amounts.lines[index];
    const rate = normalizeRate(item.tax);
    if (Math.abs(lineGross - Number(item.lineTotalGross)) > 0.005) {
      console.warn(
        `Line total for "${item.description}" recalculated: ${item.lineTotalGross} → ${lineGross}`,
      );
    }

    return {
      title: item.description,
      quantity,
      priceSet: moneyBag(unitGross, shopCurrency),
      requiresShipping: false,
      taxable: rate > 0,
      ...(rate > 0 && {
        taxLines: [
          {
            title: `USt. ${rate}%`,
            rate: rate / 100,
            priceSet: moneyBag(lineTax, shopCurrency),
          },
        ],
      }),
    };
  });

  const financialStatus = mapFinancialStatus(paymentType);

  const transactions =
    financialStatus === "PAID"
      ? [
          {
            kind: "SALE" as const,
            status: "SUCCESS" as const,
            gateway: mapGateway(paymentType),
            amountSet: moneyBag(amounts.totalGross, shopCurrency),
          },
        ]
      : [];

  const trimmedEmail = text(data.customerEmail).trim() || undefined;

  return {
    sourceName: "pumpshot-invoice",
    processedAt: parseDate(text(data.invoiceDate)),
    currency: shopCurrency,
    taxesIncluded: true,
    financialStatus,

    lineItems,
    ...(transactions.length > 0 && { transactions }),

    email: trimmedEmail,

    tags: ["generated-order", `invoice_id_${invoiceId}`],

    // Read back when the invoice PDF is downloaded again for this order.
    customAttributes: [
      { key: "invoice_id", value: invoiceId },
      { key: "order_number", value: text(data.orderNumber) },
      { key: "invoice_date", value: text(data.invoiceDate) },
      { key: "delivery_date", value: text(data.deliveryDate) },
      { key: "payment_type", value: paymentType },
      { key: "customer_number", value: text(data.customerNumber) },
      { key: "reference", value: text(data.refrence) },
      { key: "customer_uid", value: text(data.customerUID) },
      { key: "hint", value: text(data.hint) },
    ],

    metafields: [
      {
        namespace: INVOICE_NAMESPACE,
        key: INVOICE_KEY,
        value: invoiceId,
        type: "single_line_text_field",
      },
    ],

    ...customerInput(customer, nameParts),

    billingAddress: parseAddress(customerName, text(data.customerAddress)),
  };
}

/**
 * Rejects malformed requests BEFORE an invoice number is allocated: an exception while building
 * the order would otherwise count as an attempt and leave a gap in the numbering.
 */
function invalidRequest(items: unknown, data: unknown): string | null {
  if (!Array.isArray(items) || items.length === 0) {
    return "Mindestens eine Position ist erforderlich.";
  }
  const validItem = (item: unknown) => {
    const i = item as Partial<Item> | null;
    return (
      !!i &&
      typeof i.description === "string" &&
      [i.quantity, i.gross, i.tax].every((n) => Number.isFinite(n)) &&
      (i.discount === undefined || Number.isFinite(i.discount))
    );
  };
  if (!items.every(validItem)) return "Ungültige Position in der Rechnung.";
  const d = data as Partial<Data> | null;
  if (!d || typeof d.customerName !== "string" || typeof d.customerAddress !== "string") {
    return "Name und Adresse des Empfängers fehlen.";
  }
  return null;
}

// ——— Queries & Mutations ———

const CUSTOMER_BY_EMAIL_QUERY = `#graphql
  query CustomerByEmail($email: String!) {
    customerByIdentifier(identifier: { emailAddress: $email }) {
      id
    }
  }
`;

/** Deliberately loose: Shopify does the real check; this only catches obvious typos early. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function findCustomerLink(admin: AdminApiContext, email: string): Promise<CustomerLink> {
  if (!email) return null;
  const res = await admin.graphql(CUSTOMER_BY_EMAIL_QUERY, { variables: { email } });
  const json = await res.json();
  const id: string | undefined = json.data?.customerByIdentifier?.id;
  return id ? { existingId: id } : { newEmail: email };
}

const SHOP_CURRENCY_QUERY = `#graphql
  query shopCurrency {
    shop {
      currencyCode
    }
  }
`;

// Only what the app needs: every extra field is another chance for a partial error after the
// order already exists. The invoice id metafield is verified separately (ensureOrderInvoiceId).
const ORDER_CREATE_MUTATION = `#graphql
  mutation orderCreate($order: OrderCreateOrderInput!) {
    orderCreate(order: $order) {
      order {
        id
        name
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

interface OrderCreatePayload {
  order: { id: string; name: string } | null;
  userErrors: UserError[];
}

interface GraphqlBody {
  data?: { orderCreate?: Partial<OrderCreatePayload> | null } | null;
  errors?: { graphQLErrors?: unknown[] } | unknown;
}

/** The response body the admin client attaches to the error it throws on GraphQL errors. */
function errorBody(err: unknown): GraphqlBody | null {
  const body = (err as { body?: unknown } | null)?.body;
  return body && typeof body === "object" ? (body as GraphqlBody) : null;
}

function graphqlErrorDetails(body: GraphqlBody | null): string {
  const errors = body?.errors as { graphQLErrors?: unknown[] } | undefined;
  return JSON.stringify(errors?.graphQLErrors ?? errors ?? null);
}

/**
 * Runs orderCreate. The admin client throws on ANY GraphQL error, also when Shopify created the
 * order and only part of the response failed ("Partial" in the API logs). Treating that as a
 * failure would report an existing order as not created, so the payload is taken from the error.
 */
async function runOrderCreate(
  admin: AdminApiContext,
  order: ReturnType<typeof buildOrderInput>,
): Promise<OrderCreatePayload> {
  let body: GraphqlBody;
  try {
    const response = await admin.graphql(ORDER_CREATE_MUTATION, { variables: { order } });
    body = await response.json();
  } catch (err) {
    const partial = errorBody(err);
    if (!partial?.data?.orderCreate?.order?.id) throw err;
    console.warn(
      `[orderCreate] ${partial.data.orderCreate.order.id} was created, but the response contained ` +
        `GraphQL errors: ${graphqlErrorDetails(partial)}`,
    );
    body = partial;
  }
  return {
    order: body.data?.orderCreate?.order ?? null,
    userErrors: body.data?.orderCreate?.userErrors ?? [],
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { admin } = await authenticate.admin(request);
  const body = await request.json().catch(() => null);

  // The invoice number is allocated here on the server; a client-supplied one is ignored, and
  // so are client-calculated totals (the amounts are calculated from the items).
  const { items, data } = (body ?? {}) as { items?: Item[]; data?: Data };

  const invalid = invalidRequest(items, data);
  if (invalid || !items || !data) {
    return jsonResponse(
      { success: false, errors: [{ field: "items", message: invalid ?? "Ungültige Anfrage." }] },
      400,
    );
  }
  const customerEmail = text(data.customerEmail).trim();
  if (customerEmail && !EMAIL_PATTERN.test(customerEmail)) {
    return jsonResponse(
      {
        success: false,
        errors: [{ field: "customerEmail", message: `Die E-Mail-Adresse „${customerEmail}“ ist ungültig.` }],
      },
      400,
    );
  }

  try {
    const shopRes = await admin.graphql(SHOP_CURRENCY_QUERY);
    const shopResult = await shopRes.json();
    const shopCurrency: string =
      shopResult.data?.shop?.currencyCode ?? "EUR";
    // Looked up before a number is allocated, so a failure here can't leave a gap.
    const customer = await findCustomerLink(admin, customerEmail);

    const { invoiceId, created, result } = await createOrderWithInvoiceId(
      admin,
      async (allocatedId) => {
        const payload = await runOrderCreate(
          admin,
          buildOrderInput(items, data, allocatedId, shopCurrency, customer),
        );
        // An order that exists has used its number, whatever else the response says.
        return { orderId: payload.order?.id ?? null, result: payload };
      },
    );

    if (!created) {
      const errors = result.userErrors.length
        ? result.userErrors
        : [{ field: "general", message: "Shopify hat keine Bestellung angelegt." }];
      return jsonResponse({ success: false, errors }, 422);
    }
    if (result.userErrors.length > 0) {
      console.warn(`[orderCreate] ${result.order?.id} created with userErrors:`, result.userErrors);
    }

    return jsonResponse({ success: true, invoiceId, order: result.order });
  } catch (err: unknown) {
    if (err instanceof InvoiceCounterError) {
      return jsonResponse({ success: false, errors: [{ field: "invoiceId", message: err.message }] }, 409);
    }
    console.error("orderCreate failed:", err, graphqlErrorDetails(errorBody(err)));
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