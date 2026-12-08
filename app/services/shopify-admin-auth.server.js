/**
 * Shopify Admin OAuth with expiring access + refresh tokens.
 * Ported from perfumania-node2 (shopifyAuth.service.ts), adapted for a single shop.
 *
 * Flow:
 *   1. GET /shopify/install?shop=store.myshopify.com  → authorize
 *   2. GET /shopify/callback                           → save shopify_tokens
 *   3. getAdminAccessToken()                          → fresh access token (auto-refresh)
 *
 * Falls back to SHOPIFY_ADMIN_ACCESS_TOKEN when no DB row exists.
 */
import crypto from "crypto";
import prisma from "../db.server.js";

/** Refresh a few minutes early so in-flight API calls don't hit expiry. */
const ACCESS_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/** In-memory OAuth CSRF state (install → callback). */
const oauthStates = new Map();

function getShopifyAppCredentials() {
  const clientId =
    process.env.SHOPIFY_CLIENT_ID?.trim() || process.env.SHOPIFY_API_KEY?.trim();
  const clientSecret =
    process.env.SHOPIFY_CLIENT_SECRET?.trim() ||
    process.env.SHOPIFY_API_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new Error(
      "Set SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET (or SHOPIFY_API_KEY + SHOPIFY_API_SECRET) in .env"
    );
  }
  return { clientId, clientSecret };
}

export function getShopifyRedirectUri() {
  const configured = process.env.SHOPIFY_REDIRECT_URI?.trim();
  if (configured) return configured.replace(/\/$/, "");

  const base =
    process.env.APP_URL?.trim() ||
    process.env.SHOPIFY_APP_URL?.trim() ||
    process.env.SERVER_URL?.trim();
  if (!base) {
    throw new Error("Set SHOPIFY_REDIRECT_URI or APP_URL / SHOPIFY_APP_URL in .env");
  }
  return `${base.replace(/\/$/, "")}/shopify/callback`;
}

export function getShopifyAdminScopes() {
  return (
    process.env.SHOPIFY_ADMIN_SCOPES?.trim() ||
    process.env.SCOPES?.trim() ||
    "read_products,read_content,read_discounts"
  );
}

export function normalizeShopDomain(shop) {
  const cleaned = String(shop || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split("/")[0];
  const domain = cleaned.includes(".myshopify.com")
    ? cleaned
    : `${cleaned}.myshopify.com`;

  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain)) {
    throw new Error(`Invalid shop domain: ${shop}`);
  }
  return domain;
}

/**
 * Resolve the configured shop hostname for Admin API calls.
 */
export function getConfiguredShopDomain() {
  const fromEnv = process.env.SHOPIFY_STORE_DOMAIN?.trim();
  if (fromEnv) return normalizeShopDomain(fromEnv);

  const storefront =
    process.env.STOREFRONT_URL?.trim() || process.env.SHOPIFY_STOREFRONT_URL?.trim();
  if (storefront) {
    try {
      const host = storefront.includes("://")
        ? new URL(storefront).hostname
        : storefront.replace(/^https?:\/\//, "").split("/")[0];
      return normalizeShopDomain(host);
    } catch {
      // fall through
    }
  }

  throw new Error(
    "Set SHOPIFY_STORE_DOMAIN or STOREFRONT_URL (*.myshopify.com) in .env"
  );
}

export function createOAuthState(shop) {
  const state = crypto.randomBytes(16).toString("hex");
  oauthStates.set(state, {
    shop,
    expiresAt: Date.now() + OAUTH_STATE_TTL_MS
  });
  return state;
}

export function consumeOAuthState(state, shop) {
  const entry = oauthStates.get(state);
  oauthStates.delete(state);
  if (!entry) return false;
  if (entry.expiresAt < Date.now()) return false;
  return entry.shop === shop;
}

export function verifyShopifyOAuthHmac(query) {
  const { clientSecret } = getShopifyAppCredentials();
  const hmac = String(query.hmac || "");
  if (!hmac) return false;

  const message = Object.keys(query)
    .filter((key) => key !== "hmac" && key !== "signature")
    .sort()
    .map((key) => {
      const value = query[key];
      return `${key}=${Array.isArray(value) ? value.join(",") : String(value)}`;
    })
    .join("&");

  const digest = crypto.createHmac("sha256", clientSecret).update(message).digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(digest, "utf8"), Buffer.from(hmac, "utf8"));
  } catch {
    return false;
  }
}

export function buildShopifyAuthorizeUrl(shop, state) {
  const { clientId } = getShopifyAppCredentials();
  const params = new URLSearchParams({
    client_id: clientId,
    scope: getShopifyAdminScopes(),
    redirect_uri: getShopifyRedirectUri(),
    state
  });
  return `https://${shop}/admin/oauth/authorize?${params.toString()}`;
}

function addSeconds(from, seconds) {
  return new Date(from.getTime() + seconds * 1000);
}

function isAccessTokenFresh(expiresAt) {
  return new Date(expiresAt).getTime() - Date.now() > ACCESS_TOKEN_REFRESH_BUFFER_MS;
}

/**
 * Exchange authorization code for an expiring offline token pair.
 */
export async function exchangeAuthorizationCode(shop, code) {
  const { clientId, clientSecret } = getShopifyAppCredentials();

  const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      expiring: "1"
    })
  });

  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      `Shopify code exchange failed for ${shop}: ${response.status} ${JSON.stringify(body)}`
    );
  }

  if (!body.access_token || !body.refresh_token) {
    throw new Error(
      `Shopify code exchange missing tokens for ${shop}: ${JSON.stringify(body)}`
    );
  }

  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_in: Number(body.expires_in ?? 3600),
    refresh_token_expires_in: Number(body.refresh_token_expires_in ?? 7776000),
    scope: body.scope
  };
}

/**
 * Exchange refresh_token for a new access_token + refresh_token pair.
 */
export async function refreshShopifyAccessToken(shop, refreshToken) {
  const { clientId, clientSecret } = getShopifyAppCredentials();

  const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken
    })
  });

  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      `Shopify refresh failed for ${shop}: ${response.status} ${JSON.stringify(body)}`
    );
  }

  if (!body.access_token || !body.refresh_token) {
    throw new Error(
      `Shopify refresh response missing tokens for ${shop}: ${JSON.stringify(body)}`
    );
  }

  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_in: Number(body.expires_in ?? 3600),
    refresh_token_expires_in: Number(body.refresh_token_expires_in ?? 7776000),
    scope: body.scope
  };
}

/**
 * Save / replace the token pair for a shop (OAuth callback or manual upsert).
 */
export async function saveShopifyTokenPair(input) {
  const shop = normalizeShopDomain(input.shop);
  const now = new Date();
  const data = {
    accessToken: input.access_token,
    accessExpiresAt: addSeconds(now, input.expires_in),
    refreshToken: input.refresh_token,
    refreshExpiresAt: addSeconds(now, input.refresh_token_expires_in),
    scope: input.scope ?? null
  };

  return prisma.shopifyToken.upsert({
    where: { shop },
    create: { shop, ...data },
    update: data
  });
}

async function findByShopForUpdate(tx, shop) {
  const rows = await tx.$queryRaw`
    SELECT shop,
           access_token AS accessToken,
           access_expires_at AS accessExpiresAt,
           refresh_token AS refreshToken,
           refresh_expires_at AS refreshExpiresAt,
           scope,
           created_at AS createdAt,
           updated_at AS updatedAt
    FROM shopify_tokens
    WHERE shop = ${shop}
    FOR UPDATE
  `;
  return rows[0] ?? null;
}

/**
 * Returns a valid Admin access token for the configured shop.
 * Reads from MySQL shopify_tokens, refreshes near expiry (or when forceRefresh),
 * and falls back to SHOPIFY_ADMIN_ACCESS_TOKEN if no DB row exists.
 *
 * @param {{ forceRefresh?: boolean, shop?: string }} [options]
 */
export async function getAdminAccessToken(options = {}) {
  const shop = options.shop
    ? normalizeShopDomain(options.shop)
    : getConfiguredShopDomain();
  const forceRefresh = options.forceRefresh === true;

  return prisma.$transaction(async (tx) => {
    const row = await findByShopForUpdate(tx, shop);

    if (!row) {
      if (forceRefresh) {
        throw new Error(
          `Cannot force-refresh Shopify token for ${shop}: no shopify_tokens row. Visit /shopify/install?shop=${shop}`
        );
      }
      const envToken = process.env.SHOPIFY_ADMIN_ACCESS_TOKEN?.trim();
      if (envToken) {
        console.warn(
          `[shopify-admin-auth] No shopify_tokens row for ${shop}; falling back to SHOPIFY_ADMIN_ACCESS_TOKEN`
        );
        return envToken;
      }
      throw new Error(
        `No Shopify token in MySQL for shop ${shop} and no SHOPIFY_ADMIN_ACCESS_TOKEN fallback. Visit /shopify/install?shop=${shop}`
      );
    }

    if (!forceRefresh && isAccessTokenFresh(row.accessExpiresAt)) {
      return row.accessToken;
    }

    console.log(
      `[shopify-admin-auth] ${
        forceRefresh ? "Force-refreshing" : "Access token expired/near expiry for"
      } ${shop}; refreshing...`
    );
    const refreshed = await refreshShopifyAccessToken(shop, row.refreshToken);
    const now = new Date();
    const updated = await tx.shopifyToken.update({
      where: { shop },
      data: {
        accessToken: refreshed.access_token,
        accessExpiresAt: addSeconds(now, refreshed.expires_in),
        refreshToken: refreshed.refresh_token,
        refreshExpiresAt: addSeconds(now, refreshed.refresh_token_expires_in),
        scope: refreshed.scope ?? null
      }
    });

    console.log(`[shopify-admin-auth] Token refreshed and saved for ${shop}`);
    return updated.accessToken;
  });
}

/**
 * Admin GraphQL fetch with one retry after force-refresh on HTTP 401.
 */
export async function shopifyAdminGraphqlFetch(body, options = {}) {
  const shop = options.shop
    ? normalizeShopDomain(options.shop)
    : getConfiguredShopDomain();
  const apiVersion =
    options.apiVersion ||
    process.env.SHOPIFY_ADMIN_API_VERSION ||
    "2025-07";
  const url = `https://${shop}/admin/api/${apiVersion}/graphql.json`;

  const attempt = async (forceRefresh) => {
    const accessToken = await getAdminAccessToken({ shop, forceRefresh });
    return fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": accessToken
      },
      body: JSON.stringify(body)
    });
  };

  let response = await attempt(false);
  if (response.status === 401) {
    console.warn(
      `[shopify-admin-auth] Shopify 401 for ${shop} — force-refreshing token and retrying once`
    );
    response = await attempt(true);
  }
  return response;
}

export async function hasShopifyTokenRow(shop) {
  const domain = shop ? normalizeShopDomain(shop) : getConfiguredShopDomain();
  const row = await prisma.shopifyToken.findUnique({
    where: { shop: domain },
    select: { shop: true }
  });
  return Boolean(row);
}
