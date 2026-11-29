import { authenticate } from "../shopify.server";
import { kassenbuchRequest, toKassenbuchRow } from "../kassenbuch.server";

export const action = async ({ request }: { request: Request }) => {
  await authenticate.admin(request);

  try {
    const entry = (await request.json()) as Partial<Entry>;
    const json = await kassenbuchRequest("add", toKassenbuchRow(entry));
    return Response.json({ success: true, data: json });
  } catch (err) {
    console.error("[kassenbuch] add failed:", err);
    return Response.json({ success: false, error: String(err) }, { status: 502 });
  }
};
