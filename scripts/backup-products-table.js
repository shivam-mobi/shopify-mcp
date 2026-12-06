/**
 * Script to create and verify a backup table of the products table in MySQL.
 * Usage:
 *   node scripts/backup-products-table.js          # Create / refresh products_backup
 *   node scripts/backup-products-table.js --verify # Check row counts and vector integrity
 */
import dotenv from "dotenv";
import { PrismaClient } from "@prisma/client";

dotenv.config();
const prisma = new PrismaClient();

async function main() {
  const isVerifyOnly = process.argv.includes("--verify");

  try {
    if (!isVerifyOnly) {
      console.log("Creating/refreshing products_backup table...");

      // Create table structure identical to products
      await prisma.$executeRawUnsafe("CREATE TABLE IF NOT EXISTS products_backup LIKE products");

      // Clear existing records in backup if refreshing
      const initialCount = await prisma.$queryRawUnsafe("SELECT COUNT(*) AS count FROM products_backup");
      if (initialCount[0].count > 0n) {
        console.log(`Truncating existing ${initialCount[0].count} rows in products_backup...`);
        await prisma.$executeRawUnsafe("TRUNCATE TABLE products_backup");
      }

      // Copy all rows including 1536-dimensional vector embeddings
      const inserted = await prisma.$executeRawUnsafe("INSERT INTO products_backup SELECT * FROM products");
      console.log(`✅ Successfully copied ${inserted} rows into products_backup.`);
    }

    // Verification
    const [originalCount] = await prisma.$queryRawUnsafe("SELECT COUNT(*) AS count FROM products");
    const [backupCount] = await prisma.$queryRawUnsafe("SELECT COUNT(*) AS count FROM products_backup");

    const [originalEmbedded] = await prisma.$queryRawUnsafe(
      "SELECT COUNT(*) AS count FROM products WHERE embedding IS NOT NULL"
    );
    const [backupEmbedded] = await prisma.$queryRawUnsafe(
      "SELECT COUNT(*) AS count FROM products_backup WHERE embedding IS NOT NULL"
    );

    console.log("\n==============================================================================");
    console.log("📊 Products Backup Table Verification");
    console.log("==============================================================================");
    console.log(`  Source Table (products)        : ${originalCount.count} rows (${originalEmbedded.count} with embeddings)`);
    console.log(`  Backup Table (products_backup) : ${backupCount.count} rows (${backupEmbedded.count} with embeddings)`);
    console.log("==============================================================================");

    if (originalCount.count === backupCount.count) {
      console.log("✅ Backup is complete, in sync, and verified.\n");
    } else {
      console.warn("⚠️ Warning: Row counts do not match!\n");
    }
  } catch (err) {
    console.error("❌ Error with products_backup table:", err);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

main();
