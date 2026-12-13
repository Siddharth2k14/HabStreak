/*
  Warnings:

  - You are about to drop the column `nextAttemptAt` on the `outbox_events` table. All the data in the column will be lost.

*/
-- DropIndex
DROP INDEX "outbox_events_status_nextAttemptAt_createdAt_idx";

-- AlterTable
ALTER TABLE "outbox_events" DROP COLUMN "nextAttemptAt",
ADD COLUMN     "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateIndex
CREATE INDEX "outbox_events_status_availableAt_createdAt_idx" ON "outbox_events"("status", "availableAt", "createdAt");
