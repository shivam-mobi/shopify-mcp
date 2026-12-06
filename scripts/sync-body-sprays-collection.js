/**
 * Upsert product_categories rows and refresh product_category_products
 * from Shopify collections.
 *
 * Usage:
 *   node scripts/sync-body-sprays-collection.js
 *   node scripts/sync-body-sprays-collection.js --dry-run
 *   node scripts/sync-body-sprays-collection.js --handle=beauty
 */
import { PrismaClient } from "@prisma/client";
import dotenv from "dotenv";

dotenv.config();

const prisma = new PrismaClient();

const COLLECTIONS = [
  { handle: "body-sprays", name: "Body Sprays" },
  { handle: "eau-de-parfum-edp-s", name: "Eau de Parfum (EDP)" },
  { handle: "eau-de-toilette-edt-s", name: "Eau de Toilette (EDT)" },
  { handle: "beauty", name: "Beauty" }
];

const STOREFRONT_URL = (process.env.STOREFRONT_URL || "https://perfumania.com").replace(/\/+$/, "");
const SHOPIFY_ADMIN_ACCESS_TOKEN = process.env.SHOPIFY_ADMIN_ACCESS_TOKEN;
const SHOPIFY_STORE_DOMAIN =
  process.env.SHOPIFY_STORE_DOMAIN ||
  (STOREFRONT_URL.includes("://") ? new URL(STOREFRONT_URL).hostname : STOREFRONT_URL) ||
  "perfumania-tfo.myshopify.com";
const API_VERSION = process.env.SHOPIFY_ADMIN_API_VERSION || "2025-07";
const GRAPHQL_URL = `https://${SHOPIFY_STORE_DOMAIN}/admin/api/${API_VERSION}/graphql.json`;

const COLLECTION_PRODUCTS_QUERY = `
  query GetCollectionProducts($handle: String!, $after: String) {
    collectionByHandle(handle: $handle) {
      id
      handle
      title
      products(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id handle }
      }
    }
  }
`;

function numericId(gidOrId) {
  const raw = String(gidOrId || "").trim();
  const match = raw.match(/(\d+)\s*$/);
  return match ? match[1] : raw;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(argv) {
  const out = { dryRun: false, handle: null };
  for (const arg of argv.slice(2)) {
    if (arg === "--dry-run") out.dryRun = true;
    else if (arg.startsWith("--handle=")) out.handle = arg.slice(9).trim() || null;
  }
  return out;
}

async function shopifyGraphql(query, variables = {}) {
  const response = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": SHOPIFY_ADMIN_ACCESS_TOKEN
    },
    body: JSON.stringify({ query, variables })
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Shopify HTTP ${response.status}: ${JSON.stringify(json).slice(0, 400)}`);
  }
  if (Array.isArray(json.errors) && json.errors.length) {
    throw new Error(JSON.stringify(json.errors));
  }
  return json.data;
}

async function fetchCollectionProducts(handle, fallbackName) {
  const shopifyIds = [];
  let after = null;
  let title = fallbackName;

  while (true) {
    const data = await shopifyGraphql(COLLECTION_PRODUCTS_QUERY, { handle, after });
    const collection = data?.collectionByHandle;
    if (!collection) {
      throw new Error(`Shopify collection not found: ${handle}`);
    }
    if (collection.title) title = collection.title;
    for (const node of collection.products?.nodes || []) {
      const id = numericId(node.id);
      if (id) shopifyIds.push(id);
    }
    if (!collection.products?.pageInfo?.hasNextPage) break;
    after = collection.products.pageInfo.endCursor;
    await sleep(120);
  }

  return { title, shopifyIds: [...new Set(shopifyIds)] };
}

async function syncCollection({ handle, name }, dryRun) {
  const url = `${STOREFRONT_URL}/collections/${handle}`;
  const { title, shopifyIds } = await fetchCollectionProducts(handle, name);
  console.log(`[${handle}] Shopify collection "${title}" has ${shopifyIds.length} products`);

  const localProducts = shopifyIds.length
    ? await prisma.product.findMany({
        where: { shopifyProductId: { in: shopifyIds } },
        select: { id: true, shopifyProductId: true, handle: true, title: true }
      })
    : [];
  const localIds = localProducts.map((p) => p.id);
  const missing = shopifyIds.length - localProducts.length;
  console.log(`[${handle}] Matched ${localProducts.length} local products (${missing} not in products table)`);

  if (dryRun) {
    console.log(`[${handle}] Dry run — no DB writes`);
    return;
  }

  const category = await prisma.productCategory.upsert({
    where: { handle },
    update: { name: title, url },
    create: { name: title, handle, url }
  });
  console.log(`[${handle}] product_categories id=${category.id}`);

  let linked = 0;
  for (const productId of localIds) {
    await prisma.productCategoryProduct.upsert({
      where: {
        productId_categoryId: { productId, categoryId: category.id }
      },
      update: {},
      create: { productId, categoryId: category.id }
    });
    linked += 1;
  }

  const removed = await prisma.productCategoryProduct.deleteMany({
    where: {
      categoryId: category.id,
      ...(localIds.length ? { productId: { notIn: localIds } } : {})
    }
  });

  console.log(`[${handle}] Linked ${linked} rows in product_category_products`);
  console.log(`[${handle}] Removed ${removed.count} stale mappings`);
}

async function main() {
  const { dryRun, handle } = parseArgs(process.argv);

  if (!SHOPIFY_ADMIN_ACCESS_TOKEN) {
    throw new Error("SHOPIFY_ADMIN_ACCESS_TOKEN is required");
  }

  let collections = COLLECTIONS;
  if (handle) {
    collections = COLLECTIONS.filter((c) => c.handle === handle);
    if (!collections.length) {
      throw new Error(`Unknown handle "${handle}". Use: ${COLLECTIONS.map((c) => c.handle).join(", ")}`);
    }
  }

  for (const collection of collections) {
    await syncCollection(collection, dryRun);
  }
}

main()
  .catch((err) => {
    console.error("[collection-sync] failed:", err.message || err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
