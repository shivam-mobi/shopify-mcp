/**
 * GET /shopify/callback
 * Shopify redirects here after approve. Exchanges code and upserts shopify_tokens.
 * Set this exact URL as the app Redirect URL in the Dev Dashboard.
 */
import {
  consumeOAuthState,
  exchangeAuthorizationCode,
  getShopifyRedirectUri,
  normalizeShopDomain,
  saveShopifyTokenPair,
  verifyShopifyOAuthHmac
} from "../services/shopify-admin-auth.server";

export async function loader({ request }) {
  try {
    const url = new URL(request.url);
    const query = Object.fromEntries(url.searchParams.entries());
    const shopParam = String(query.shop || "");
    const code = String(query.code || "");
    const state = String(query.state || "");

    if (!shopParam || !code || !state) {
      return Response.json(
        { error: "Missing shop, code, or state in callback query" },
        { status: 400 }
      );
    }

    const shop = normalizeShopDomain(shopParam);

    if (!verifyShopifyOAuthHmac(query)) {
      return Response.json({ error: "Invalid Shopify HMAC" }, { status: 400 });
    }

    if (!consumeOAuthState(state, shop)) {
      return Response.json(
        { error: "Invalid or expired OAuth state. Restart install." },
        { status: 400 }
      );
    }

    const tokenPair = await exchangeAuthorizationCode(shop, code);
    const saved = await saveShopifyTokenPair({
      shop,
      access_token: tokenPair.access_token,
      refresh_token: tokenPair.refresh_token,
      expires_in: tokenPair.expires_in,
      refresh_token_expires_in: tokenPair.refresh_token_expires_in,
      scope: tokenPair.scope ?? null
    });

    console.log(`[shopify/callback] Token saved for ${saved.shop}`);

    return Response.json({
      message: "Shopify app installed. Token saved/updated in shopify_tokens.",
      data: {
        shop: saved.shop,
        scope: saved.scope,
        access_expires_at: saved.accessExpiresAt,
        refresh_expires_at: saved.refreshExpiresAt,
        redirect_uri_used: getShopifyRedirectUri()
      }
    });
  } catch (error) {
    console.error("[shopify/callback] error:", error);
    return Response.json(
      { error: error?.message || "Shopify callback failed" },
      { status: 500 }
    );
  }
}
