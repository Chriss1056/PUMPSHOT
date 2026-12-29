import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { POLARIS_URL } from "./lib/polaris";
import { createExpiringTokenMigration } from "./expiring-token.server";

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.October26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.SingleMerchant,
  // Must match the polarisUrl passed to <AppProvider> (preload header vs. script tag).
  polarisUrl: POLARIS_URL,
  future: {
    // Offline tokens expire after an hour and are refreshed automatically (refresh token is
    // stored in the Session table). A leaked token stops working on its own.
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

// Moves a session stored before the flag above was enabled to an expiring token (once).
const ensureExpiringOfflineTokens = createExpiringTokenMigration({
  apiKey: process.env.SHOPIFY_API_KEY || "",
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  storage: shopify.sessionStorage,
  findNonExpiring: () =>
    prisma.session.findMany({
      where: { isOnline: false, expires: null },
      select: { id: true, shop: true, state: true, accessToken: true },
    }),
});

function afterTokenMigration<F extends (request: Request) => Promise<unknown>>(authenticateFn: F): F {
  return (async (request: Request) => {
    await ensureExpiringOfflineTokens();
    return authenticateFn(request);
  }) as F;
}

export default shopify;
export const apiVersion = ApiVersion.October26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = {
  ...shopify.authenticate,
  admin: afterTokenMigration(shopify.authenticate.admin),
  webhook: afterTokenMigration(shopify.authenticate.webhook),
};
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
