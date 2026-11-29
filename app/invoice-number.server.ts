import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";

/**
 * Invoice number allocation.
 *
 * Numbers have the form `YYYY-NNNNN`. The shop metafield `pumpshot.invoice_id` holds the
 * NEXT number to hand out; every order stores its own number in its `pumpshot.invoice_id`
 * metafield.
 *
 * All allocations (orders/create webhook, manual invoices, PDFs for orders that were missed)
 * go through `withInvoiceLock`, so within this process two invoices can never receive the
 * same number. The app runs as a single container, so an in-process lock is sufficient.
 */

export const INVOICE_NAMESPACE = "pumpshot";
export const INVOICE_KEY = "invoice_id";
const TIME_ZONE = "Europe/Vienna";

// State lives on globalThis so it survives module re-evaluation during dev (HMR).
const state = globalThis as typeof globalThis & {
  __pumpshotInvoiceLock?: Promise<void>;
  __pumpshotLastIssued?: string;
};

// ────────────────────────────────────────────────────────
//  Pure helpers
// ────────────────────────────────────────────────────────

interface ParsedId {
  year: number;
  seq: number;
}

export function fiscalYear(now: Date = new Date()): number {
  return Number(
    new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, year: "numeric" }).format(now),
  );
}

function parseInvoiceId(value: string | null | undefined): ParsedId | null {
  const match = /^(\d{4})-(\d+)$/.exec((value ?? "").trim());
  if (!match) return null;
  return { year: Number(match[1]), seq: Number(match[2]) };
}

function formatInvoiceId({ year, seq }: ParsedId): string {
  return `${year}-${String(seq).padStart(5, "0")}`;
}

function isAfter(a: ParsedId, b: ParsedId): boolean {
  return a.year > b.year || (a.year === b.year && a.seq > b.seq);
}

/**
 * The number the next invoice will receive, given the stored counter.
 *
 * - Missing/malformed counter, or a counter from a previous year → `${year}-00001`.
 * - A counter from a *later* year is kept as is (never move backwards).
 * - `lastIssued` (the last number handed out by this process) is a safety net in case writing
 *   the counter failed: the result is always greater than it.
 */
export function resolveNextInvoiceId(
  counter: string | null | undefined,
  lastIssued?: string | null,
  year: number = fiscalYear(),
): string {
  const fromCounter = parseInvoiceId(counter);
  let next: ParsedId =
    fromCounter && fromCounter.year >= year ? fromCounter : { year, seq: 1 };

  const last = parseInvoiceId(lastIssued);
  if (last && last.year >= year && !isAfter(next, last)) {
    next = { year: last.year, seq: last.seq + 1 };
  }
  return formatInvoiceId(next);
}

export function incrementInvoiceId(invoiceId: string): string {
  const parsed = parseInvoiceId(invoiceId);
  if (!parsed) throw new Error(`Invalid invoice id "${invoiceId}"`);
  return formatInvoiceId({ year: parsed.year, seq: parsed.seq + 1 });
}

function rememberIssued(invoiceId: string): void {
  const current = parseInvoiceId(state.__pumpshotLastIssued);
  const issued = parseInvoiceId(invoiceId);
  if (issued && (!current || isAfter(issued, current))) {
    state.__pumpshotLastIssued = invoiceId;
  }
}

// ────────────────────────────────────────────────────────
//  In-process async mutex
// ────────────────────────────────────────────────────────

export async function withInvoiceLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = state.__pumpshotInvoiceLock ?? Promise.resolve();
  state.__pumpshotInvoiceLock = gate;
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

// ────────────────────────────────────────────────────────
//  GraphQL
// ────────────────────────────────────────────────────────

const SHOP_COUNTER_QUERY = `#graphql
  query InvoiceCounter($ns: String!, $key: String!) {
    shop {
      id
      metafield(namespace: $ns, key: $key) {
        value
      }
    }
  }
`;

const ORDER_INVOICE_QUERY = `#graphql
  query OrderInvoiceId($id: ID!, $ns: String!, $key: String!) {
    order(id: $id) {
      metafield(namespace: $ns, key: $key) {
        value
      }
    }
  }
`;

const METAFIELDS_SET = `#graphql
  mutation InvoiceMetafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields {
        id
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

async function readCounter(
  admin: AdminApiContext,
): Promise<{ shopId: string; counter: string | null }> {
  const res = await admin.graphql(SHOP_COUNTER_QUERY, {
    variables: { ns: INVOICE_NAMESPACE, key: INVOICE_KEY },
  });
  const json = await res.json();
  const shopId: string | undefined = json.data?.shop?.id;
  if (!shopId) throw new Error("Could not resolve shop id");
  return { shopId, counter: json.data?.shop?.metafield?.value ?? null };
}

export async function getOrderInvoiceId(
  admin: AdminApiContext,
  orderGid: string,
): Promise<string | null> {
  const res = await admin.graphql(ORDER_INVOICE_QUERY, {
    variables: { id: orderGid, ns: INVOICE_NAMESPACE, key: INVOICE_KEY },
  });
  const json = await res.json();
  return json.data?.order?.metafield?.value || null;
}

async function setInvoiceMetafield(
  admin: AdminApiContext,
  ownerId: string,
  value: string,
): Promise<void> {
  const res = await admin.graphql(METAFIELDS_SET, {
    variables: {
      metafields: [
        {
          ownerId,
          namespace: INVOICE_NAMESPACE,
          key: INVOICE_KEY,
          type: "single_line_text_field",
          value,
        },
      ],
    },
  });
  const json = await res.json();
  const errors = json.data?.metafieldsSet?.userErrors ?? [];
  if (errors.length > 0) {
    throw new Error(`metafieldsSet failed for ${ownerId}: ${JSON.stringify(errors)}`);
  }
}

async function advanceCounter(
  admin: AdminApiContext,
  shopId: string,
  issued: string,
  attempts = 3,
): Promise<boolean> {
  const next = incrementInvoiceId(issued);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await setInvoiceMetafield(admin, shopId, next);
      return true;
    } catch (err) {
      console.error(
        `[invoice] advancing counter to ${next} failed (attempt ${attempt}/${attempts}):`,
        err,
      );
    }
  }
  return false;
}

// ────────────────────────────────────────────────────────
//  Public API
// ────────────────────────────────────────────────────────

/** The number the next invoice will receive (read-only, for display). */
export async function peekNextInvoiceId(admin: AdminApiContext): Promise<string> {
  const { counter } = await readCounter(admin);
  return resolveNextInvoiceId(counter, state.__pumpshotLastIssued);
}

/**
 * Give an existing order an invoice number. Idempotent: returns the order's number if it
 * already has one. The counter is advanced before the order is stamped (gap > duplicate).
 */
export async function assignInvoiceIdToOrder(
  admin: AdminApiContext,
  orderGid: string,
): Promise<string> {
  return withInvoiceLock(async () => {
    // Checked inside the lock so concurrent deliveries of the same webhook can't both allocate.
    const existing = await getOrderInvoiceId(admin, orderGid);
    if (existing) return existing;

    const { shopId, counter } = await readCounter(admin);
    const invoiceId = resolveNextInvoiceId(counter, state.__pumpshotLastIssued);

    await setInvoiceMetafield(admin, shopId, incrementInvoiceId(invoiceId));
    rememberIssued(invoiceId);
    await setInvoiceMetafield(admin, orderGid, invoiceId);

    return invoiceId;
  });
}

/**
 * Create a new order that carries the next invoice number. `create` receives the number and
 * reports whether the order was created. The counter is only advanced when it was, so failed
 * validation (userErrors) doesn't burn a number.
 */
export async function createOrderWithInvoiceId<T>(
  admin: AdminApiContext,
  create: (invoiceId: string) => Promise<{ created: boolean; result: T }>,
): Promise<{ invoiceId: string; created: boolean; result: T }> {
  return withInvoiceLock(async () => {
    const { shopId, counter } = await readCounter(admin);
    const invoiceId = resolveNextInvoiceId(counter, state.__pumpshotLastIssued);

    let outcome: { created: boolean; result: T };
    try {
      outcome = await create(invoiceId);
    } catch (err) {
      // Unknown whether Shopify created the order: burn the number rather than risk a duplicate.
      rememberIssued(invoiceId);
      await advanceCounter(admin, shopId, invoiceId);
      throw err;
    }

    if (outcome.created) {
      rememberIssued(invoiceId);
      const advanced = await advanceCounter(admin, shopId, invoiceId);
      if (!advanced) {
        console.error(
          `[invoice] ${invoiceId} was used but the shop counter could not be advanced. ` +
            `This process will keep counting correctly; set pumpshot.invoice_id to ` +
            `${incrementInvoiceId(invoiceId)} if the app restarts before the next invoice.`,
        );
      }
    }
    return { invoiceId, ...outcome };
  });
}
