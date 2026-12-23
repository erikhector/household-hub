-- AlterTable
ALTER TABLE "OAuthAuthorizationCode" ADD COLUMN     "agentTokenId" TEXT,
ADD COLUMN     "usedAt" TIMESTAMP(3);
