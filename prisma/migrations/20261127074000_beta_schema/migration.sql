-- Preserve existing accounts and subscriptions; no legacy database import is performed.
ALTER TABLE `User`
    MODIFY `googleToken` TEXT NULL,
    ADD COLUMN `language` VARCHAR(191) NOT NULL DEFAULT 'ru',
    ADD COLUMN `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    ADD COLUMN `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);
ALTER TABLE `User` ALTER COLUMN `updatedAt` DROP DEFAULT;

ALTER TABLE `Subscription` DROP FOREIGN KEY `Subscription_userId_fkey`;
ALTER TABLE `Subscription`
    MODIFY `calendarId` VARCHAR(512) NULL,
    ADD COLUMN `attendeeName` VARCHAR(191) NOT NULL DEFAULT '',
    ADD COLUMN `calendarName` VARCHAR(191) NULL,
    ADD COLUMN `googleSyncToken` TEXT NULL,
    ADD COLUMN `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    ADD COLUMN `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);
UPDATE `Subscription` SET `attendeeName` = `attendeeId`;
ALTER TABLE `Subscription` ALTER COLUMN `attendeeName` DROP DEFAULT;
ALTER TABLE `Subscription` ALTER COLUMN `updatedAt` DROP DEFAULT;
-- Existing duplicate (userId, attendeeId) rows must be resolved before deployment.
CREATE UNIQUE INDEX `Subscription_userId_attendeeId_key` ON `Subscription`(`userId`, `attendeeId`);
CREATE INDEX `Subscription_attendeeId_idx` ON `Subscription`(`attendeeId`);
ALTER TABLE `Subscription` ADD CONSTRAINT `Subscription_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE `ModeusEvent` (
    `id` VARCHAR(191) NOT NULL,
    `name` TEXT NOT NULL,
    `courseName` TEXT NOT NULL,
    `typeId` VARCHAR(191) NOT NULL,
    `roomName` TEXT NOT NULL,
    `startsAt` DATETIME(3) NOT NULL,
    `endsAt` DATETIME(3) NOT NULL,
    `teachers` JSON NOT NULL,
    `attendeeIds` JSON NOT NULL,
    `contentHash` CHAR(64) NOT NULL,
    `lastSeenAt` DATETIME(3) NOT NULL,
    `active` BOOLEAN NOT NULL DEFAULT true,
    INDEX `ModeusEvent_startsAt_endsAt_idx`(`startsAt`, `endsAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `CalendarEvent` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `subscriptionId` INTEGER NOT NULL,
    `modeusEventId` VARCHAR(191) NOT NULL,
    `googleEventId` VARCHAR(512) NULL,
    `syncedHash` CHAR(64) NOT NULL,
    `deleted` BOOLEAN NOT NULL DEFAULT false,
    `deletionNotified` BOOLEAN NOT NULL DEFAULT false,
    `startsAt` DATETIME(3) NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,
    UNIQUE INDEX `CalendarEvent_subscriptionId_modeusEventId_key`(`subscriptionId`, `modeusEventId`),
    INDEX `CalendarEvent_startsAt_idx`(`startsAt`),
    INDEX `CalendarEvent_subscriptionId_deleted_idx`(`subscriptionId`, `deleted`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `OAuthState` (
    `state` VARCHAR(128) NOT NULL,
    `userId` INTEGER NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `consumedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    INDEX `OAuthState_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`state`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `SystemState` (
    `key` VARCHAR(191) NOT NULL,
    `value` LONGTEXT NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,
    PRIMARY KEY (`key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `CalendarEvent` ADD CONSTRAINT `CalendarEvent_subscriptionId_fkey` FOREIGN KEY (`subscriptionId`) REFERENCES `Subscription`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `CalendarEvent` ADD CONSTRAINT `CalendarEvent_modeusEventId_fkey` FOREIGN KEY (`modeusEventId`) REFERENCES `ModeusEvent`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `OAuthState` ADD CONSTRAINT `OAuthState_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
