-- AlterTable
ALTER TABLE "users" ADD COLUMN     "passwordResetExpiresAt" TIMESTAMP(3),
ADD COLUMN     "passwordResetHash" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "users_passwordResetHash_key" ON "users"("passwordResetHash");
