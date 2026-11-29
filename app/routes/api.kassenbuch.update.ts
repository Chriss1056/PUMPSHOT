import { authenticate } from "../shopify.server";
import { kassenbuchRequest, toKassenbuchRow } from "../kassenbuch.server";

export const action = async ({ request }: { request: Request }) => {
  await authenticate.admin(request);

  try {
    const entry = (await request.json()) as Partial<Entry>;
    if (entry.id === undefined || entry.id === null) {
      return Response.json({ success: false, error: "id is required" }, { status: 400 });
    }
    const json = await kassenbuchRequest("update", { id: entry.id, ...toKassenbuchRow(entry) });
    return Response.json({ success: true, data: json });
  } catch (err) {
    console.error("[kassenbuch] update failed:", err);
    return Response.json({ success: false, error: String(err) }, { status: 502 });
  }
};
