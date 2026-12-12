-- AlterTable
ALTER TABLE "conversations" ADD COLUMN     "snoozedUntil" TIMESTAMP(3),
ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'open';

-- CreateIndex
CREATE INDEX "conversations_profileId_status_idx" ON "conversations"("profileId", "status");

-- CreateIndex
CREATE INDEX "conversations_status_snoozedUntil_idx" ON "conversations"("status", "snoozedUntil");
