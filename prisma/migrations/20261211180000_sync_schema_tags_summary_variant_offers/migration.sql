-- DropForeignKey
ALTER TABLE `products` DROP FOREIGN KEY `products_applicable_offer_id_fkey`;

-- DropIndex
DROP INDEX `products_applicable_offer_id_idx` ON `products`;

-- AlterTable
ALTER TABLE `Conversation` ADD COLUMN `summary` TEXT NULL,
    ADD COLUMN `summaryThroughMessageId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `product_variants` ADD COLUMN `applicable_offer_id` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `products` DROP COLUMN `applicable_offer_id`;

-- CreateTable
CREATE TABLE `product_tags` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `product_tags_name_key`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `product_tag_products` (
    `id` VARCHAR(191) NOT NULL,
    `product_id` VARCHAR(191) NOT NULL,
    `tag_id` VARCHAR(191) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `product_tag_products_tag_id_idx`(`tag_id`),
    INDEX `product_tag_products_product_id_idx`(`product_id`),
    UNIQUE INDEX `product_tag_products_product_id_tag_id_key`(`product_id`, `tag_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `product_variants_applicable_offer_id_idx` ON `product_variants`(`applicable_offer_id`);

-- AddForeignKey
ALTER TABLE `product_tag_products` ADD CONSTRAINT `product_tag_products_product_id_fkey` FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `product_tag_products` ADD CONSTRAINT `product_tag_products_tag_id_fkey` FOREIGN KEY (`tag_id`) REFERENCES `product_tags`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `product_variants` ADD CONSTRAINT `product_variants_applicable_offer_id_fkey` FOREIGN KEY (`applicable_offer_id`) REFERENCES `applicable_offers`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

