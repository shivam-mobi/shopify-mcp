/**
 * Manually save / update a Shopify token pair in MySQL (shopify_tokens).
 *
 * Usage:
 *   npm run shopify:upsert-token -- \
 *     --shop=perfumania-tfo.myshopify.com \
 *     --access=shpca_xxx \
 *     --refresh=shprt_xxx \
 *     --expires_in=3600 \
 *     --refresh_expires_in=7776000 \
 *     --scope=read_products,read_content
 */
import "dotenv/config";
import { saveShopifyTokenPair } from "../app/services/shopify-admin-auth.server.js";
import prisma from "../app/db.server.js";

function getArg(name) {
  const prefix = `--${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : undefined;
}

async function run() {
  const shop = getArg("shop");
  const access = getArg("access");
  const refresh = getArg("refresh");
  const expiresIn = Number(getArg("expires_in") ?? 3600);
  const refreshExpiresIn = Number(getArg("refresh_expires_in") ?? 7776000);
  const scope = getArg("scope") ?? null;

  if (!shop || !access || !refresh) {
    console.error(
      "Required: --shop=... --access=... --refresh=... [--expires_in=3600] [--refresh_expires_in=7776000] [--scope=...]"
    );
    process.exit(1);
  }

  try {
    const row = await saveShopifyTokenPair({
      shop,
      access_token: access,
      refresh_token: refresh,
      expires_in: expiresIn,
      refresh_token_expires_in: refreshExpiresIn,
      scope
    });
    console.log("✅ Token saved for shop:", row.shop);
    console.log("   access_expires_at:", row.accessExpiresAt.toISOString());
    console.log("   refresh_expires_at:", row.refreshExpiresAt.toISOString());
  } catch (error) {
    console.error("❌ Failed to upsert token:", error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

run();
