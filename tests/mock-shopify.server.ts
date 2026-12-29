// Replaces app/shopify.server.ts in the test bundle.
const g = globalThis as any;

export const authenticate = {
  admin: async () => {
    if (g.__mockUnauthenticated) throw new Response(null, { status: 401 });
    return { admin: g.__mockAdmin, cors: (r: Response) => r, session: { shop: "test.myshopify.com" } };
  },
  webhook: async (request: Request) => {
    const payload = await request.json();
    const session = g.__mockWebhookSession ?? null;
    return {
      payload,
      session: session ?? undefined,
      admin: session ? g.__mockAdmin : undefined,
      shop: "test.myshopify.com",
      topic: "ORDERS_CREATE",
    };
  },
};

export default {};
