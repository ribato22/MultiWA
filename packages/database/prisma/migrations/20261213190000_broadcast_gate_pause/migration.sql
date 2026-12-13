-- AlterTable
ALTER TABLE "broadcasts" ADD COLUMN     "pauseReason" TEXT,
ADD COLUMN     "resumeAt" TIMESTAMP(3);

