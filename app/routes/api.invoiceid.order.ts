/**
 * Invoice number of an order, for order block versions released before the block read it from
 * Shopify directly. Kept so older block versions keep working until the new one is released;
 * can be removed after that.
 */
import { authenticate } from "../shopify.server";
import { getOrderInvoiceId } from "../invoice-number.server";

export const loader = async ({ request }: { request: Request }) => {
  const { cors } = await authenticate.admin(request);
  return cors(Response.json({}));
};

export const action = async ({ request }: { request: Request }) => {
  const { cors, admin } = await authenticate.admin(request);

  const body = await request.json().catch(() => null);
  const orderId = body?.order_id;
  if (typeof orderId !== "string" || orderId.length === 0) {
    return cors(Response.json({ error: "order_id is required" }, { status: 400 }));
  }

  const value = await getOrderInvoiceId(admin, orderId);

  return cors(Response.json({ metafield: value ? { value } : null }));
};
