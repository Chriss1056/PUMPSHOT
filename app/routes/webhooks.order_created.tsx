import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { assignInvoiceIdToOrder } from "../invoice-number.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { payload, session, admin, shop, topic } = await authenticate.webhook(request);

  if (!session || !admin) {
    // No stored offline session for this shop (e.g. fresh database after a redeploy).
    // Answer with a non-2xx so Shopify retries the delivery instead of the order silently
    // ending up without an invoice number. Opening the app in Shopify admin once creates
    // the session again.
    console.error(
      `[invoice] ${topic} for ${shop}: no offline session stored, responding 503 so Shopify retries.`,
    );
    return new Response(null, { status: 503 });
  }

  if (payload.source_name === "pos") {
    return Response.json({ ok: true });
  }

  const orderGid: string | undefined = payload.admin_graphql_api_id;
  if (!orderGid) {
    console.error("[invoice] payload missing admin_graphql_api_id");
    return Response.json({ ok: true });
  }

  try {
    const invoiceId = await assignInvoiceIdToOrder(admin, orderGid);
    console.log(`[invoice] ${orderGid} has invoice id ${invoiceId}`);
    return Response.json({ ok: true, invoiceId });
  } catch (err) {
    console.error("[invoice] allocation failed:", err);
    return new Response(null, { status: 500 });
  }
};
