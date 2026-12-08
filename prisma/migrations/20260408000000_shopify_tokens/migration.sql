-- Expiring Shopify Admin OAuth access + refresh tokens (perfumania-node2 pattern).
CREATE TABLE `shopify_tokens` (
    `shop` VARCHAR(255) NOT NULL,
    `access_token` TEXT NOT NULL,
    `access_expires_at` DATETIME(3) NOT NULL,
    `refresh_token` TEXT NOT NULL,
    `refresh_expires_at` DATETIME(3) NOT NULL,
    `scope` TEXT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`shop`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
