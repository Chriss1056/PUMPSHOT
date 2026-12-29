// In-memory stand-in for the parts of the Shopify Admin GraphQL API the app uses.
export const SHOP_ID = "gid://shopify/Shop/1";

export interface FakeOrder {
  id: string;
  sourceName: string;
  metafield: string | null;
  details?: Record<string, unknown>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class FakeStore {
  private counterValue: string | null = null;
  /** Like Metafield.updatedAt: changes on every write, also when the value stays the same. */
  counterUpdatedAt: string | null = null;
  private writeTick = 0;
  get counter(): string | null {
    return this.counterValue;
  }
  set counter(value: string | null) {
    this.counterValue = value;
    this.counterUpdatedAt = value === null ? null : `2026-12-29T00:00:${String(++this.writeTick).padStart(2, "0")}Z`;
  }
  /** Existing customers by email. */
  customers = new Map<string, string>();
  orders = new Map<string, FakeOrder>();
  failCounterWrites = 0;
  /** orderCreate creates the order but the response carries a GraphQL error (client throws). */
  partialErrorOnCreate = false;
  /** orderCreate creates the order without the metafield from the input. */
  dropMetafieldOnCreate = false;
  counterWrites: string[] = [];
  createdOrderInputs: any[] = [];
  private nextOrderNumber = 1000;

  constructor(counter: string | null) {
    this.counter = counter;
  }

  addOrder(order: FakeOrder) {
    this.orders.set(order.id, order);
  }

  admin = {
    graphql: async (query: string, opts?: { variables?: any }) => {
      await sleep(Math.random() * 6); // random latency → realistic interleaving
      const data = this.handle(query, opts?.variables ?? {});
      if (data?.errors) {
        // Like @shopify/shopify-api: any GraphQL error throws, with the full body attached.
        throw Object.assign(new Error(data.errors.graphQLErrors[0].message), { body: data });
      }
      return { json: async () => data };
    },
  };

  private handle(query: string, v: any): any {
    if (/query InvoiceCounter/.test(query)) {
      return { data: { shop: { id: SHOP_ID, metafield: this.counter ? { value: this.counter, updatedAt: this.counterUpdatedAt } : null } } };
    }
    if (/query OrderInvoiceId/.test(query)) {
      const o = this.orders.get(v.id);
      return { data: { order: o ? { metafield: o.metafield ? { value: o.metafield } : null } : null } };
    }
    if (/mutation InvoiceMetafieldsSet/.test(query)) {
      for (const mf of v.metafields) {
        if (mf.ownerId === SHOP_ID) {
          if (this.failCounterWrites > 0) {
            this.failCounterWrites--;
            return { data: { metafieldsSet: { metafields: [], userErrors: [{ field: ["value"], message: "simulated failure", code: "X" }] } } };
          }
          this.counter = mf.value;
          this.counterWrites.push(mf.value);
        } else {
          const o = this.orders.get(mf.ownerId);
          if (!o) return { data: { metafieldsSet: { metafields: [], userErrors: [{ field: ["ownerId"], message: "not found", code: "X" }] } } };
          o.metafield = mf.value;
        }
      }
      return { data: { metafieldsSet: { metafields: [{ id: "mf", updatedAt: this.counterUpdatedAt }], userErrors: [] } } };
    }
    if (/query CustomerByEmail/.test(query)) {
      const id = this.customers.get(String(v.email).toLowerCase());
      return { data: { customerByIdentifier: id ? { id } : null } };
    }
    if (/query shopCurrency/.test(query)) {
      return { data: { shop: { currencyCode: "EUR" } } };
    }
    if (/mutation orderCreate/.test(query)) {
      const input = v.order;
      this.createdOrderInputs.push(input);
      if (!input.lineItems?.length) {
        return { data: { orderCreate: { order: null, userErrors: [{ field: ["lineItems"], message: "Line items can't be blank" }] } } };
      }
      if (input.email === "rejected@example.com") {
        return { data: { orderCreate: { order: null, userErrors: [{ field: ["email"], message: "Email is invalid" }] } } };
      }
      const id = `gid://shopify/Order/${this.nextOrderNumber++}`;
      const invoiceId = this.dropMetafieldOnCreate ? null : input.metafields?.[0]?.value ?? null;
      this.addOrder({ id, sourceName: "pumpshot-invoice", metafield: invoiceId });
      const body: any = { data: { orderCreate: { order: { id, name: `#${id.split("/").pop()}` }, userErrors: [] } } };
      if (this.partialErrorOnCreate) {
        body.errors = { graphQLErrors: [{ message: "Invalid field arguments", path: ["orderCreate", "order", "x"], extensions: { code: "INVALID_FIELD_ARGUMENTS" } }] };
      }
      return body;
    }
    if (/query InvoiceOrder/.test(query)) {
      const o = this.orders.get(v.id);
      if (!o) return { data: { order: null } };
      return {
        data: {
          order: {
            id: o.id,
            sourceName: o.sourceName,
            metafield: o.metafield ? { value: o.metafield } : null,
            ...(o.details ?? {}),
          },
        },
      };
    }
    throw new Error("FakeStore: unhandled query:\n" + query.slice(0, 120));
  }
}
