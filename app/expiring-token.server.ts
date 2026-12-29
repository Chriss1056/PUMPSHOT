import { Session } from "@shopify/shopify-app-react-router/server";

/**
 * One-time move of stored offline sessions to expiring offline access tokens.
 *
 * With `future.expiringOfflineAccessTokens` the library requests expiring tokens for NEW
 * sessions and refreshes them, but it keeps using a stored non-expiring token forever. This
 * exchanges such a token for an expiring token + refresh token (Shopify's "migrate all
 * installations at once" path), so no merchant has to reopen the app and webhooks keep working.
 * https://shopify.dev/docs/apps/build/authentication-authorization/migrate-to-expiring-offline-access-tokens
 *
 * It runs on the first authenticated request of a process (not at startup), so the health
 * check container of autoswitch.sh never touches the shared session database.
 */

const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const OFFLINE_TOKEN_TYPE = "urn:shopify:params:oauth:token-type:offline-access-token";
const RETRY_AFTER_MS = 5 * 60 * 1000;
/** Sessions are keyed by the shop's permanent myshopify.com domain. */
const MYSHOPIFY_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i;

export interface StoredOfflineSession {
  id: string;
  shop: string;
  state: string;
  accessToken: string;
}

interface Options {
  apiKey: string;
  apiSecretKey: string;
  storage: { storeSession(session: Session): Promise<boolean> };
  /** Offline sessions whose token never expires (no `expires` date). */
  findNonExpiring: () => Promise<StoredOfflineSession[]>;
  fetch?: typeof fetch;
}

interface TokenResponse {
  access_token?: string;
  scope?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
}

export function createExpiringTokenMigration(options: Options): () => Promise<void> {
  const doFetch = options.fetch ?? fetch;
  let done = false;
  let running: Promise<void> | null = null;
  let retryAt = 0;

  async function migrateSession(stored: StoredOfflineSession): Promise<void> {
    if (!MYSHOPIFY_DOMAIN.test(stored.shop)) {
      throw new Error("stored session has an unexpected shop domain");
    }
    const response = await doFetch(`https://${stored.shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_id: options.apiKey,
        client_secret: options.apiSecretKey,
        grant_type: TOKEN_EXCHANGE_GRANT,
        subject_token: stored.accessToken,
        subject_token_type: OFFLINE_TOKEN_TYPE,
        requested_token_type: OFFLINE_TOKEN_TYPE,
        expiring: "1",
      }),
    });
    const body = (await response.json().catch(() => null)) as TokenResponse | null;
    if (!response.ok || !body?.access_token || !body.expires_in) {
      throw new Error(`token exchange returned HTTP ${response.status}`);
    }

    const now = Date.now();
    const session = new Session({
      id: stored.id,
      shop: stored.shop,
      state: stored.state,
      isOnline: false,
      accessToken: body.access_token,
      scope: body.scope,
      expires: new Date(now + body.expires_in * 1000),
      ...(body.refresh_token && body.refresh_token_expires_in
        ? {
            refreshToken: body.refresh_token,
            refreshTokenExpires: new Date(now + body.refresh_token_expires_in * 1000),
          }
        : {}),
    });
    try {
      await options.storage.storeSession(session);
    } catch (err) {
      // The old token may already be retired: opening the app once creates a new session.
      console.error(
        `[auth] ${stored.shop}: received an expiring token but could not store it. ` +
          `Open the app in Shopify admin once to create a new session.`,
        err,
      );
      throw err;
    }
    console.log(`[auth] ${stored.shop}: offline session now uses an expiring access token.`);
  }

  async function migrateAll(): Promise<void> {
    const sessions = await options.findNonExpiring();
    let failed = false;
    for (const stored of sessions) {
      try {
        await migrateSession(stored);
      } catch (err) {
        failed = true;
        console.error(`[auth] ${stored.shop}: moving to an expiring access token failed:`, err);
      }
    }
    if (failed) {
      retryAt = Date.now() + RETRY_AFTER_MS;
    } else {
      done = true;
    }
  }

  /** Resolves once the migration ran (or was skipped). Never throws: the old token keeps working. */
  return async function ensureExpiringOfflineTokens(): Promise<void> {
    if (done || Date.now() < retryAt) return;
    running ??= migrateAll()
      .catch((err) => {
        retryAt = Date.now() + RETRY_AFTER_MS;
        console.error("[auth] moving to expiring access tokens failed:", err);
      })
      .finally(() => {
        running = null;
      });
    await running;
  };
}
