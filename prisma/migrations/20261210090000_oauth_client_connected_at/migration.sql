-- AlterTable
ALTER TABLE "OAuthClient" ADD COLUMN     "connectedAt" TIMESTAMP(3);

-- A client that already has a grant has been connected.
UPDATE "OAuthClient" SET "connectedAt" = "createdAt"
WHERE EXISTS (SELECT 1 FROM "AgentToken" t WHERE t."clientId" = "OAuthClient"."id");
