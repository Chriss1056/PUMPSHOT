import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";

/**
 * Invoice number allocation.
 *
 * Numbers have the form `YYYY-NNNNN`. The shop metafield `pumpshot.invoice_id` holds the
 * NEXT number to hand out; every order stores its own number in its `pumpshot.invoice_id`
 * metafield.
 *
 * The shop metafield is the source of truth and may be changed by hand at any time (e.g. in
 * Shopify admin): every allocation and every preview reads it fresh, and a manual value is
 * used as is, also when it is lower than numbers handed out before. A value that isn't a
 * valid invoice number is rejected instead of silently restarting the sequence at 00001.
 *
 * All allocations (orders/create webhook, manual invoices, PDFs for orders that were missed)
 * go through `withInvoiceLock`, so within this process two invoices can never receive the
 * same number. The app runs as a single container, so an in-process lock is sufficient.
 */

export const INVOICE_NAMESPACE = "pumpshot";
export const INVOICE_KEY = "invoice_id";
const TIME_ZONE = "Europe/Vienna";

/** The shop counter holds something that isn't a valid invoice number. */
export class InvoiceCounterError extends Error {
  constructor(value: string) {
    super(
      `Der Rechnungszähler (Shop-Metafeld ${INVOICE_NAMESPACE}.${INVOICE_KEY}) enthält „${value}“. ` +
        `Erwartet wird die nächste Rechnungsnummer im Format JJJJ-NNNNN, z. B. ${fiscalYear()}-00001.`,
    );
    this.name = "InvoiceCounterError";
  }
}

// State lives on globalThis so it survives module re-evaluation during dev (HMR).
const state = globalThis as typeof globalThis & {
  __pumpshotInvoiceLock?: Promise<void>;
  /**
   * Only set while advancing the counter failed after a number was used: `stale` and
   * `staleUpdatedAt` describe the shop metafield as it still is, `next` is the value that should
   * have been written. It is written as soon as possible (see repairPendingCounter). As soon as
   * the metafield changes in any way (written later, or saved by hand, even with the same
   * value), it is ignored: a manual value always wins.
   */
  __pumpshotPendingCounter?: { stale: string | null; staleUpdatedAt: string | null; next: string };
};

interface CounterRead {
  shopId: string;
  counter: string | null;
  /** When the shop metafield was last written (null if it doesn't exist). */
  updatedAt: string | null;
}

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

/**
 * The number the next invoice will receive, given the stored counter.
 *
 * - No counter yet → `${year}-00001`.
 * - A counter from a previous year → `${year}-00001` (new numbering every year).
 * - A counter from this or a later year is used as is.
 * - Anything else → `InvoiceCounterError` (never guess, that could produce duplicates).
 */
export function resolveNextInvoiceId(
  counter: string | null | undefined,
  year: number = fiscalYear(),
): string {
  const raw = (counter ?? "").trim();
  if (!raw) return formatInvoiceId({ year, seq: 1 });

  const parsed = parseInvoiceId(raw);
  if (!parsed || parsed.seq < 1) throw new InvoiceCounterError(raw);
  return formatInvoiceId(parsed.year >= year ? parsed : { year, seq: 1 });
}

export function incrementInvoiceId(invoiceId: string): string {
  const parsed = parseInvoiceId(invoiceId);
  if (!parsed) throw new Error(`Invalid invoice id "${invoiceId}"`);
  return formatInvoiceId({ year: parsed.year, seq: parsed.seq + 1 });
}

/** True while the shop metafield is exactly as it was when advancing it failed. */
function pendingApplies(read: CounterRead): boolean {
  const pending = state.__pumpshotPendingCounter;
  return (
    !!pending && pending.stale === read.counter && pending.staleUpdatedAt === read.updatedAt
  );
}

/** The stored counter, unless this process failed to advance it and nobody changed it since. */
function effectiveCounter(read: CounterRead): string | null {
  return pendingApplies(read) ? state.__pumpshotPendingCounter!.next : read.counter;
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
        updatedAt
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
        updatedAt
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

async function readCounter(admin: AdminApiContext): Promise<CounterRead> {
  const res = await admin.graphql(SHOP_COUNTER_QUERY, {
    variables: { ns: INVOICE_NAMESPACE, key: INVOICE_KEY },
  });
  const json = await res.json();
  const shopId: string | undefined = json.data?.shop?.id;
  if (!shopId) throw new Error("Could not resolve shop id");
  const metafield = json.data?.shop?.metafield;
  return { shopId, counter: metafield?.value ?? null, updatedAt: metafield?.updatedAt ?? null };
}

/**
 * Writes a counter value this process couldn't write earlier, so the shop metafield (what you
 * see in Shopify admin) and the app agree again. Dropped instead when the metafield changed in
 * the meantime. Call inside the lock.
 */
async function repairPendingCounter(admin: AdminApiContext, read: CounterRead): Promise<CounterRead> {
  const pending = state.__pumpshotPendingCounter;
  if (!pending) return read;
  if (!pendingApplies(read)) {
    // Written or edited since the failed write: the stored value wins.
    state.__pumpshotPendingCounter = undefined;
    return read;
  }
  try {
    const updatedAt = await setInvoiceMetafield(admin, read.shopId, pending.next);
    state.__pumpshotPendingCounter = undefined;
    console.log(`[invoice] shop counter set to ${pending.next} (earlier write had failed).`);
    return { ...read, counter: pending.next, updatedAt };
  } catch (err) {
    console.error(`[invoice] setting the shop counter to ${pending.next} failed again:`, err);
    return read;
  }
}

/** Reads the counter for an allocation (call inside the lock). */
async function readCounterForAllocation(
  admin: AdminApiContext,
): Promise<CounterRead & { invoiceId: string }> {
  const read = await repairPendingCounter(admin, await readCounter(admin));
  return { ...read, invoiceId: resolveNextInvoiceId(effectiveCounter(read)) };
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

/** Returns the metafield's new updatedAt. */
async function setInvoiceMetafield(
  admin: AdminApiContext,
  ownerId: string,
  value: string,
): Promise<string | null> {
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
  return json.data?.metafieldsSet?.metafields?.[0]?.updatedAt ?? null;
}

/** Sets the shop counter to the number after `issued`. Returns false if every attempt failed. */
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
      state.__pumpshotPendingCounter = undefined;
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

/**
 * Marks `invoiceId` as used. If the counter can't be written, this process remembers it and
 * writes it on the next read (preview or allocation).
 */
async function markUsed(admin: AdminApiContext, read: CounterRead, invoiceId: string): Promise<void> {
  if (await advanceCounter(admin, read.shopId, invoiceId)) return;
  const next = incrementInvoiceId(invoiceId);
  state.__pumpshotPendingCounter = { stale: read.counter, staleUpdatedAt: read.updatedAt, next };
  console.error(
    `[invoice] ${invoiceId} was used but the shop counter could not be advanced. The app ` +
      `continues with ${next} and retries the write on the next read; if the app restarts ` +
      `before that, set ${INVOICE_NAMESPACE}.${INVOICE_KEY} to ${next} by hand.`,
  );
}

/**
 * Safety net after orderCreate: makes sure the new order carries its number, even if Shopify
 * dropped the metafield from the input. Runs inside the lock, so the orders/create webhook
 * (which waits for the lock) finds the number and doesn't hand out a second one.
 */
async function ensureOrderInvoiceId(
  admin: AdminApiContext,
  orderGid: string,
  invoiceId: string,
): Promise<void> {
  try {
    const current = await getOrderInvoiceId(admin, orderGid);
    if (current === invoiceId) return;
    if (current) {
      console.error(`[invoice] ${orderGid} was created with ${invoiceId} but carries ${current}.`);
      return;
    }
    await setInvoiceMetafield(admin, orderGid, invoiceId);
    console.warn(`[invoice] ${orderGid} had no invoice id after orderCreate; set it to ${invoiceId}.`);
  } catch (err) {
    console.error(`[invoice] could not verify the invoice id of ${orderGid}:`, err);
  }
}

// ────────────────────────────────────────────────────────
//  Public API
// ────────────────────────────────────────────────────────

/** The number the next invoice will receive (for display; repairs a counter that lags behind). */
export async function peekNextInvoiceId(admin: AdminApiContext): Promise<string> {
  if (!state.__pumpshotPendingCounter) {
    return resolveNextInvoiceId(effectiveCounter(await readCounter(admin)));
  }
  return withInvoiceLock(async () => {
    const read = await repairPendingCounter(admin, await readCounter(admin));
    return resolveNextInvoiceId(effectiveCounter(read));
  });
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

    const { shopId, invoiceId } = await readCounterForAllocation(admin);
    if (!(await advanceCounter(admin, shopId, invoiceId))) {
      throw new Error(`Could not advance the invoice counter past ${invoiceId}`);
    }
    await setInvoiceMetafield(admin, orderGid, invoiceId);

    return invoiceId;
  });
}

/**
 * Create a new order that carries the next invoice number. `create` receives the number and
 * returns the id of the created order (null if Shopify rejected it). The counter is only
 * advanced when an order was created, so failed validation (userErrors) doesn't burn a number.
 */
export async function createOrderWithInvoiceId<T>(
  admin: AdminApiContext,
  create: (invoiceId: string) => Promise<{ orderId: string | null; result: T }>,
): Promise<{ invoiceId: string; created: boolean; result: T }> {
  return withInvoiceLock(async () => {
    const read = await readCounterForAllocation(admin);
    const { invoiceId } = read;

    let outcome: { orderId: string | null; result: T };
    try {
      outcome = await create(invoiceId);
    } catch (err) {
      // Unknown whether Shopify created the order: burn the number rather than risk a duplicate.
      await markUsed(admin, read, invoiceId);
      throw err;
    }

    if (outcome.orderId) {
      await markUsed(admin, read, invoiceId);
      await ensureOrderInvoiceId(admin, outcome.orderId, invoiceId);
    }
    return { invoiceId, created: outcome.orderId !== null, result: outcome.result };
  });
}
