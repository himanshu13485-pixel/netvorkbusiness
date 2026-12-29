-- AlterTable
ALTER TABLE "Tenant" ALTER COLUMN "messageBilling" SET DEFAULT 'WALLET';

-- AlterTable
ALTER TABLE "WaAccount" ADD COLUMN     "creditConfigId" TEXT,
ADD COLUMN     "creditDetail" TEXT,
ADD COLUMN     "creditStatus" TEXT NOT NULL DEFAULT 'NONE';
