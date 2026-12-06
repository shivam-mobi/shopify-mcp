/**
 * Generate OpenAI embeddings for products with enriched Collections and Tags from Shopify.
 *
 * Usage:
 *   node scripts/embed-products-with-tags-collections.js                 # Embed all active products needing embeddings
 *   node scripts/embed-products-with-tags-collections.js --limit=5      # Test on 5 products
 *   node scripts/embed-products-with-tags-collections.js --dry-run      # Print embedding text only (no OpenAI/DB calls)
 *   node scripts/embed-products-with-tags-collections.js --handle=chill-perfume # Embed a specific product
 *   node scripts/embed-products-with-tags-collections.js --force        # Re-embed even if embedding already exists
 *   node scripts/embed-products-with-tags-collections.js --batch-size=50 # Configure batch size (default 50)
 *   node scripts/embed-products-with-tags-collections.js --refresh-shopify # Force refresh of Shopify cache
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { PrismaClient } from "@prisma/client";
import dotenv from "dotenv";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const prisma = new PrismaClient();

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_EMBEDDING_MODEL = process.env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-small";
const COST_PER_TOKEN = 0.00000002;
const DEFAULT_BATCH_SIZE = 50;

const SHOPIFY_ADMIN_ACCESS_TOKEN = process.env.SHOPIFY_ADMIN_ACCESS_TOKEN;
const STOREFRONT_URL = (process.env.STOREFRONT_URL || "https://perfumania.com").replace(/\/+$/, "");
const SHOPIFY_STORE_DOMAIN =
  process.env.SHOPIFY_STORE_DOMAIN ||
  (STOREFRONT_URL.includes("://") ? new URL(STOREFRONT_URL).hostname : STOREFRONT_URL) ||
  "perfumania-tfo.myshopify.com";
const SHOPIFY_ADMIN_API_VERSION = process.env.SHOPIFY_ADMIN_API_VERSION || "2025-07";
const GRAPHQL_URL = `https://${SHOPIFY_STORE_DOMAIN}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`;

const CACHE_DIR = join(__dirname, "cache");
const CACHE_FILE = join(CACHE_DIR, "shopify-metadata-cache.json");
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

const PRODUCT_INCLUDE = {
  brand: true,
  gender: true,
  productType: true,
  fragranceFamily: true,
  scentType: true,
  variants: {
    include: { applicableOffer: true },
    orderBy: { position: "asc" }
  },
  notes: {
    include: { note: true, type: true },
    orderBy: [{ type: { position: "asc" } }, { position: "asc" }]
  },
  categories: { include: { category: true } },
  review: true
};

function parseArgs(argv) {
  const out = {
    limit: null,
    handle: null,
    force: false,
    dryRun: false,
    batchSize: DEFAULT_BATCH_SIZE,
    refreshShopify: false,
    allStatuses: false
  };

  for (const arg of argv.slice(2)) {
    if (arg.startsWith("--limit=")) {
      const n = Number(arg.slice(8));
      if (Number.isFinite(n) && n > 0) out.limit = n;
    } else if (arg.startsWith("--batch-size=")) {
      const n = Number(arg.slice(13));
      if (Number.isFinite(n) && n > 0) out.batchSize = n;
    } else if (arg.startsWith("--handle=")) {
      out.handle = arg.slice(9).trim() || null;
    } else if (arg === "--force") {
      out.force = true;
    } else if (arg === "--dry-run") {
      out.dryRun = true;
    } else if (arg === "--refresh-shopify") {
      out.refreshShopify = true;
    } else if (arg === "--all-statuses") {
      out.allStatuses = true;
    }
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function notesByType(notes = []) {
  const grouped = { key: [], top: [], middle: [], base: [] };
  for (const row of notes) {
    const code = row.type?.code;
    const name = row.note?.name;
    if (grouped[code] && name) grouped[code].push(name);
  }
  return grouped;
}

function variantSummary(variants = []) {
  return variants
    .map((v) => {
      const size = String(v.option1 || v.title || "").trim();
      const price = v.price != null ? `$${Number(v.price).toFixed(2)}` : "";
      if (size && price) return `${size} (${price})`;
      return size || price;
    })
    .filter(Boolean);
}

/**
 * Fetch products from Shopify Admin GraphQL with their tags and full collections.
 */
async function fetchShopifyProductsMetadata({ refresh = false } = {}) {
  if (!refresh && existsSync(CACHE_FILE)) {
    try {
      const cached = JSON.parse(readFileSync(CACHE_FILE, "utf-8"));
      const age = Date.now() - (cached.timestamp || 0);
      if (age < CACHE_MAX_AGE_MS && cached.items && Object.keys(cached.items).length > 0) {
        console.log(
          `[shopify-cache] Loaded ${Object.keys(cached.items).length} products from cache (${Math.round(age / 60000)}m old).`
        );
        return cached.items;
      }
    } catch {
      // Fall through to live fetch on corrupt cache
    }
  }

  if (!SHOPIFY_ADMIN_ACCESS_TOKEN) {
    console.warn("[shopify-fetch] No SHOPIFY_ADMIN_ACCESS_TOKEN set; skipping live Shopify fetch.");
    return {};
  }

  console.log(`[shopify-fetch] Fetching products, tags, and collections from Shopify (${SHOPIFY_STORE_DOMAIN})...`);
  const items = {}; // keyed by shopifyProductId (numeric string) and handle
  let cursor = null;
  let page = 0;
  const started = Date.now();

  const query = `
    query GetProductsMetadata($first: Int!, $after: String) {
      products(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          handle
          tags
          collections(first: 50) {
            nodes {
              title
            }
          }
        }
      }
    }
  `;

  while (true) {
    page++;
    let response;
    let json;
    try {
      response = await fetch(GRAPHQL_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Access-Token": SHOPIFY_ADMIN_ACCESS_TOKEN
        },
        body: JSON.stringify({
          query,
          variables: { first: 150, after: cursor }
        })
      });
      json = await response.json();
    } catch (err) {
      console.error(`[shopify-fetch] Request failed on page ${page}:`, err.message);
      await sleep(2000);
      continue;
    }

    if (!response.ok || json.errors) {
      const throttle = json?.extensions?.cost?.throttleStatus;
      if (response.status === 429 || json.errors?.some((e) => e.extensions?.code?.includes("THROTTLE"))) {
        const waitMs = Math.max(1500, (throttle?.restoreRate ? 1000 : 2000) * 2);
        console.warn(`[shopify-fetch] Throttled on page ${page}, waiting ${waitMs}ms...`);
        await sleep(waitMs);
        continue;
      }
      throw new Error(`Shopify GraphQL error: ${JSON.stringify(json.errors || json)}`);
    }

    const nodes = json.data?.products?.nodes || [];
    for (const node of nodes) {
      const numericId = String(node.id || "").replace(/\D+/g, "");
      const collections = (node.collections?.nodes || []).map((c) => c.title).filter(Boolean);
      const tags = (node.tags || []).map((t) => String(t).trim()).filter(Boolean);

      const entry = {
        shopifyProductId: numericId,
        handle: node.handle,
        collections,
        tags
      };

      if (numericId) items[numericId] = entry;
      if (node.handle) items[node.handle] = entry;
    }

    process.stdout.write(
      `\r[shopify-fetch] Page ${page} fetched (${nodes.length} products, total unique: ${Object.keys(items).length / 2 | 0})...`
    );

    const pageInfo = json.data?.products?.pageInfo;
    if (!pageInfo?.hasNextPage) break;
    cursor = pageInfo.endCursor;
    await sleep(150); // Be respectful to Shopify API
  }

  console.log(`\n[shopify-fetch] Completed in ${((Date.now() - started) / 1000).toFixed(1)}s.`);

  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(CACHE_FILE, JSON.stringify({ timestamp: Date.now(), items }, null, 2));
    console.log(`[shopify-cache] Saved cache to ${CACHE_FILE}`);
  } catch (err) {
    console.warn("[shopify-cache] Could not write cache file:", err.message);
  }

  return items;
}

/**
 * Build rich embedding text representation of product including collections & tags.
 */
function buildEmbeddingContent(product, shopifyMeta = {}) {
  const notes = notesByType(product.notes);
  const sizes = variantSummary(product.variants);

  // Collections: prefer full Shopify collection titles; fallback to DB category names
  const shopifyCollections = shopifyMeta.collections || [];
  const dbCategories = (product.categories || [])
    .map((row) => row.category?.name)
    .filter(Boolean);
  const collections = shopifyCollections.length > 0 ? shopifyCollections : dbCategories;

  // Tags: from Shopify
  const tags = shopifyMeta.tags || [];

  const offer =
    product.variants?.find((v) => v.applicableOffer)?.applicableOffer?.name ||
    product.variants?.find((v) => v.applicableOffer)?.applicableOffer?.offerText ||
    null;

  const lines = [
    product.title,
    product.brand?.name ? `Brand: ${product.brand.name}` : "",
    product.gender?.name ? `Gender: ${product.gender.name}` : "",
    product.productType?.name ? `Product type: ${product.productType.name}` : "",
    product.fragranceFamily?.name ? `Fragrance family: ${product.fragranceFamily.name}` : "",
    product.scentType?.name ? `Scent type: ${product.scentType.name}` : "",
    notes.key.length ? `Key notes: ${notes.key.join(", ")}` : "",
    notes.top.length ? `Top notes: ${notes.top.join(", ")}` : "",
    notes.middle.length ? `Middle notes: ${notes.middle.join(", ")}` : "",
    notes.base.length ? `Base notes: ${notes.base.join(", ")}` : "",
    sizes.length ? `Sizes: ${sizes.join(", ")}` : "",
    offer ? `Offer: ${offer}` : "",
    collections.length ? `Collections: ${collections.join(", ")}` : "",
    tags.length ? `Tags: ${tags.join(", ")}` : "",
    product.description ? `Description: ${product.description}` : ""
  ];

  return lines.filter(Boolean).join("\n");
}

async function loadProducts({ limit, handle, force, allStatuses }) {
  if (handle) {
    const product = await prisma.product.findUnique({
      where: { handle },
      include: PRODUCT_INCLUDE
    });
    if (!product) {
      console.log(`[load-products] Product not found with handle: ${handle}`);
      return [];
    }
    return [product];
  }

  let whereClauses = [];
  if (!allStatuses) {
    whereClauses.push("status = 'active'");
  }
  if (!force) {
    whereClauses.push("embedding IS NULL");
  }

  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const limitSql = limit ? `LIMIT ${Number(limit)}` : "";

  const rows = await prisma.$queryRawUnsafe(
    `SELECT id FROM products ${whereSql} ORDER BY last_synced_at DESC ${limitSql}`
  );

  if (!rows.length) return [];
  const idList = rows.map((r) => r.id);

  const products = await prisma.product.findMany({
    where: { id: { in: idList } },
    include: PRODUCT_INCLUDE
  });

  const order = new Map(idList.map((id, i) => [id, i]));
  products.sort((a, b) => order.get(a.id) - order.get(b.id));
  return products;
}

/**
 * Call OpenAI API for a batch of input texts.
 */
async function embedBatch(texts = [], retries = 3) {
  if (!texts.length) return { vectors: [], tokensUsed: 0, durationMs: 0 };

  const payload = {
    model: OPENAI_EMBEDDING_MODEL,
    input: texts
  };

  for (let attempt = 1; attempt <= retries; attempt++) {
    const started = Date.now();
    try {
      const response = await fetch("https://api.openai.com/v1/embeddings", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${OPENAI_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      });

      const data = await response.json();
      const durationMs = Date.now() - started;

      if (response.status === 429 && attempt < retries) {
        console.warn(`[openai-embed] Rate limited, waiting ${attempt * 3000}ms...`);
        await sleep(attempt * 3000);
        continue;
      }

      if (!response.ok) {
        throw new Error(`OpenAI API error ${response.status}: ${JSON.stringify(data)}`);
      }

      const vectors = (data.data || []).map((item) => item.embedding);
      const tokensUsed = data.usage?.total_tokens || 0;
      return { vectors, tokensUsed, durationMs };
    } catch (err) {
      if (attempt === retries) throw err;
      console.warn(`[openai-embed] Error on attempt ${attempt}: ${err.message}. Retrying in 2s...`);
      await sleep(2000);
    }
  }
}

/**
 * Save embedding and enriched embedding_content for a product in MySQL.
 */
async function saveEmbedding(productId, text, vector, { tokensUsed, costUsd }) {
  await prisma.$executeRawUnsafe(
    `UPDATE products
     SET embedding = STRING_TO_VECTOR(?),
         embedding_content = ?,
         token_count = ?,
         llm_cost = ?,
         updated_at = CURRENT_TIMESTAMP(3)
     WHERE id = ?`,
    JSON.stringify(vector),
    text,
    tokensUsed,
    costUsd,
    productId
  );
}

async function main() {
  const args = parseArgs(process.argv);

  console.log("==============================================================================");
  console.log("🌟 Product Embeddings with Collections & Tags");
  console.log("==============================================================================");
  console.log(`Model:             ${OPENAI_EMBEDDING_MODEL}`);
  console.log(`Scope:             ${args.allStatuses ? "all statuses" : "active products only"}`);
  console.log(`Filter:            ${args.force ? "all (force overwrite)" : "missing embeddings only"}`);
  console.log(`Batch Size:        ${args.batchSize}`);
  console.log(`Limit:             ${args.handle ? "1 (by handle)" : args.limit || "all matching"}`);
  if (args.handle) console.log(`Handle:            ${args.handle}`);
  if (args.dryRun) console.log("Dry Run:           ENABLED (no API calls, no DB updates)");
  console.log("==============================================================================");

  if (!args.dryRun && !OPENAI_API_KEY) {
    console.error("❌ Error: OPENAI_API_KEY is not set in .env");
    process.exit(1);
  }

  // 1. Fetch / Load Shopify Metadata (Collections & Tags)
  const shopifyMetadata = await fetchShopifyProductsMetadata({
    refresh: args.refreshShopify
  });

  // 2. Load Products to Embed from DB
  const products = await loadProducts(args);
  console.log(`\n📦 Found ${products.length} products to process in database.`);

  if (!products.length) {
    console.log("✨ All products already have embeddings. Use --force to re-embed.");
    return;
  }

  let totalEmbedded = 0;
  let totalSkipped = 0;
  let totalFailed = 0;
  let totalTokens = 0;
  let totalCost = 0;
  const overallStarted = Date.now();

  // If dry-run, show preview of first few products and exit
  if (args.dryRun) {
    console.log("\n--- Previewing Embedding Content (Dry Run) ---");
    const previewCount = Math.min(products.length, 3);
    for (let i = 0; i < previewCount; i++) {
      const p = products[i];
      const meta = shopifyMetadata[p.shopifyProductId] || shopifyMetadata[p.handle] || {};
      const content = buildEmbeddingContent(p, meta);
      console.log(`\n[Product #${i + 1}] ${p.title} (${p.handle}):`);
      console.log("--------------------------------------------------");
      console.log(content);
      console.log("--------------------------------------------------");
    }
    console.log(`\nDry run completed for ${products.length} products.`);
    return;
  }

  // Process in batches
  const batchSize = Math.max(1, args.batchSize);
  for (let i = 0; i < products.length; i += batchSize) {
    const chunk = products.slice(i, i + batchSize);
    const batchItems = [];

    for (const p of chunk) {
      const meta = shopifyMetadata[p.shopifyProductId] || shopifyMetadata[p.handle] || {};
      const content = buildEmbeddingContent(p, meta);
      if (!content.trim()) {
        totalSkipped++;
        continue;
      }
      batchItems.push({ product: p, content });
    }

    if (!batchItems.length) continue;

    try {
      const texts = batchItems.map((item) => item.content);
      const { vectors, tokensUsed, durationMs } = await embedBatch(texts);

      if (vectors.length !== batchItems.length) {
        throw new Error(
          `OpenAI returned ${vectors.length} embeddings for ${batchItems.length} inputs.`
        );
      }

      const batchCost = tokensUsed * COST_PER_TOKEN;
      const tokensPerItem = Math.round(tokensUsed / batchItems.length);
      const costPerItem = batchCost / batchItems.length;

      // Update MySQL
      await Promise.all(
        batchItems.map((item, idx) =>
          saveEmbedding(item.product.id, item.content, vectors[idx], {
            tokensUsed: tokensPerItem,
            costUsd: costPerItem
          })
        )
      );

      totalTokens += tokensUsed;
      totalCost += batchCost;
      totalEmbedded += batchItems.length;

      const progress = (((i + chunk.length) / products.length) * 100).toFixed(1);
      const elapsed = ((Date.now() - overallStarted) / 1000).toFixed(1);
      console.log(
        `[${progress}%] Batch ${Math.floor(i / batchSize) + 1} (${batchItems.length} items): ` +
          `Saved in ${durationMs}ms | ${tokensUsed} tokens ($${batchCost.toFixed(5)}) | elapsed: ${elapsed}s`
      );

      await sleep(100); // 100ms throttle between batches
    } catch (err) {
      totalFailed += batchItems.length;
      console.error(`❌ Batch failed at index ${i}:`, err.message);
    }
  }

  const totalTimeSec = ((Date.now() - overallStarted) / 1000).toFixed(1);

  console.log("\n==============================================================================");
  console.log("🎉 Embedding Generation Complete");
  console.log("==============================================================================");
  console.log(`  Products Processed:  ${products.length}`);
  console.log(`  Embeddings Created:  ${totalEmbedded}`);
  console.log(`  Skipped:             ${totalSkipped}`);
  console.log(`  Failed:              ${totalFailed}`);
  console.log(`  Total Tokens:        ${totalTokens.toLocaleString()}`);
  console.log(`  Total OpenAI Cost:   $${totalCost.toFixed(4)} USD`);
  console.log(`  Time Elapsed:        ${totalTimeSec}s`);
  console.log("==============================================================================");
}

main()
  .catch((err) => {
    console.error("❌ Fatal Error in embed-products-with-tags-collections:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
