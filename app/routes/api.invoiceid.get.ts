import { authenticate } from "../shopify.server";
import { peekNextInvoiceId } from "../invoice-number.server";

/** Returns the invoice number the next manual invoice will receive (display only). */
export const loader = async ({ request }: { request: Request }) => {
  const { cors, admin } = await authenticate.admin(request);

  const nextInvoiceId = await peekNextInvoiceId(admin);

  return cors(Response.json({ nextInvoiceId }));
};
