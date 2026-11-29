import { authenticate } from "../shopify.server";
import { kassenbuchRequest } from "../kassenbuch.server";

export const action = async ({ request }: { request: Request }) => {
  await authenticate.admin(request);

  try {
    const { id } = (await request.json()) as { id?: number };
    if (id === undefined || id === null) {
      return Response.json({ success: false, error: "id is required" }, { status: 400 });
    }
    const json = await kassenbuchRequest("delete", { id });
    return Response.json({ success: true, data: json });
  } catch (err) {
    console.error("[kassenbuch] delete failed:", err);
    return Response.json({ success: false, error: String(err) }, { status: 502 });
  }
};
