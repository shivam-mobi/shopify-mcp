/**
 * GET /shopify/install?shop=store.myshopify.com
 * Redirects the merchant to Shopify's OAuth authorize screen (expiring offline tokens).
 */
import {
  buildShopifyAuthorizeUrl,
  createOAuthState,
  getConfiguredShopDomain,
  normalizeShopDomain
} from "../services/shopify-admin-auth.server";

export async function loader({ request }) {
  try {
    const url = new URL(request.url);
    const shopParam = url.searchParams.get("shop") || "";
    const shop = shopParam
      ? normalizeShopDomain(shopParam)
      : getConfiguredShopDomain();

    const state = createOAuthState(shop);
    const authorizeUrl = buildShopifyAuthorizeUrl(shop, state);
    console.log(`[shopify/install] Redirecting ${shop} → authorize`);
    return Response.redirect(authorizeUrl, 302);
  } catch (error) {
    console.error("[shopify/install] error:", error);
    return Response.json(
      { error: error?.message || "Shopify install failed" },
      { status: 400 }
    );
  }
}
