-- AlterTable
ALTER TABLE "broadcasts" ADD COLUMN     "bulkBatch" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "broadcasts_profileId_bulkBatch_key" ON "broadcasts"("profileId", "bulkBatch");
