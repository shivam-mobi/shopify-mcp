import { randomUUID } from "crypto";
import prisma from "../app/db.server.js";

function tagsFromEmbeddingContent(content) {
  const line = String(content || "")
    .split("\n")
    .find((row) => row.startsWith("Tags:"));
  if (!line) return [];
  return line
    .slice("Tags:".length)
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

async function run() {
  console.log("[sync-tags-and-genders] Starting...");

  // 1. Get gender IDs
  const genders = await prisma.productGender.findMany();
  const genderMap = new Map(genders.map((g) => [g.name.toLowerCase(), g.id]));
  const boysId = genderMap.get("boys");
  const girlsId = genderMap.get("girls");
  const kidsId = genderMap.get("kids");

  console.log("Gender IDs:", { boysId, girlsId, kidsId });

  // 2. Load existing tags
  const existingTags = await prisma.productTag.findMany({ select: { id: true, name: true } });
  const tagIdByName = new Map(existingTags.map((t) => [t.name.toLowerCase(), t.id]));
  console.log(`Loaded ${tagIdByName.size} existing tags from product_tags`);

  // 3. Load all products with embeddingContent
  const products = await prisma.product.findMany({
    select: { id: true, title: true, embeddingContent: true, genderId: true }
  });
  console.log(`Processing ${products.length} products...`);

  let updatedGenders = 0;
  let newTagsCreated = 0;
  let newLinksCreated = 0;

  // Collect all unique tags needed
  const productTagPairs = [];
  const allNeededTags = new Set();

  for (const product of products) {
    const rawTags = tagsFromEmbeddingContent(product.embeddingContent);
    const lowerTags = rawTags.map((t) => t.toLowerCase());

    // Check gender assignment
    let targetGenderId = null;
    if (lowerTags.includes("gender_boys")) {
      targetGenderId = boysId;
    } else if (lowerTags.includes("gender_girls")) {
      targetGenderId = girlsId;
    } else if (lowerTags.includes("gender_kids") || lowerTags.includes("type_kids")) {
      targetGenderId = kidsId;
    }

    if (targetGenderId && product.genderId !== targetGenderId) {
      await prisma.product.update({
        where: { id: product.id },
        data: { genderId: targetGenderId }
      });
      updatedGenders++;
    }

    // Collect tags
    for (const tag of rawTags) {
      allNeededTags.add(tag);
      productTagPairs.push({ productId: product.id, tagName: tag });
    }
  }

  console.log(`Updated gender on ${updatedGenders} products`);
  console.log(`Found ${allNeededTags.size} unique tags across all products`);

  // Insert missing tags in bulk
  const tagsToInsert = [];
  for (const tagName of allNeededTags) {
    const key = tagName.toLowerCase();
    if (!tagIdByName.has(key)) {
      const id = randomUUID();
      tagIdByName.set(key, id);
      tagsToInsert.push({ id, name: tagName });
    }
  }

  if (tagsToInsert.length > 0) {
    console.log(`Inserting ${tagsToInsert.length} new tags into product_tags...`);
    for (let i = 0; i < tagsToInsert.length; i += 500) {
      const chunk = tagsToInsert.slice(i, i + 500);
      await prisma.productTag.createMany({
        data: chunk,
        skipDuplicates: true
      });
      newTagsCreated += chunk.length;
    }
  }

  // Load existing links
  const existingLinks = await prisma.productTagProduct.findMany({
    select: { productId: true, tagId: true }
  });
  const linkSet = new Set(existingLinks.map((l) => `${l.productId}:${l.tagId}`));
  console.log(`Loaded ${linkSet.size} existing product_tag_products links`);

  // Build links to insert
  const linksToInsert = [];
  for (const pair of productTagPairs) {
    const tagId = tagIdByName.get(pair.tagName.toLowerCase());
    if (!tagId) continue;
    const key = `${pair.productId}:${tagId}`;
    if (!linkSet.has(key)) {
      linkSet.add(key);
      linksToInsert.push({ id: randomUUID(), productId: pair.productId, tagId });
    }
  }

  console.log(`Inserting ${linksToInsert.length} new links into product_tag_products...`);
  for (let i = 0; i < linksToInsert.length; i += 1000) {
    const chunk = linksToInsert.slice(i, i + 1000);
    await prisma.productTagProduct.createMany({
      data: chunk,
      skipDuplicates: true
    });
    newLinksCreated += chunk.length;
  }

  console.log(`[sync-tags-and-genders] Done! Summary:`);
  console.log(`  Genders updated: ${updatedGenders}`);
  console.log(`  New tags created: ${newTagsCreated}`);
  console.log(`  New links created: ${newLinksCreated}`);
  console.log(`  Total links now: ${linkSet.size}`);
}

run()
  .catch((err) => console.error(err))
  .finally(() => prisma.$disconnect());
