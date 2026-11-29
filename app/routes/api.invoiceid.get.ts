import { authenticate } from "../shopify.server";
import { InvoiceCounterError, peekNextInvoiceId } from "../invoice-number.server";

// The counter can be changed by hand at any time, so this must never be served from a cache.
const NO_STORE = { "Cache-Control": "no-store" };

/** Returns the invoice number the next manual invoice will receive (display only). */
export const loader = async ({ request }: { request: Request }) => {
  const { cors, admin } = await authenticate.admin(request);

  try {
    const nextInvoiceId = await peekNextInvoiceId(admin);
    return cors(Response.json({ nextInvoiceId }, { headers: NO_STORE }));
  } catch (err) {
    if (err instanceof InvoiceCounterError) {
      return cors(
        Response.json({ nextInvoiceId: null, error: err.message }, { status: 409, headers: NO_STORE }),
      );
    }
    throw err;
  }
};
