-- AlterTable
ALTER TABLE "Subscriber" ADD COLUMN IF NOT EXISTS "subjectCycleNumber" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "EmailJob" ADD COLUMN IF NOT EXISTS "selectedSubjectId" TEXT;
ALTER TABLE "EmailJob" ADD COLUMN IF NOT EXISTS "selectedSubjectFlowKey" TEXT;
ALTER TABLE "EmailJob" ADD COLUMN IF NOT EXISTS "selectedSubjectLine" TEXT;
ALTER TABLE "EmailJob" ADD COLUMN IF NOT EXISTS "selectedSubjectCycleNumber" INTEGER;

-- CreateTable
CREATE TABLE IF NOT EXISTS "EmailSubject" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "flowKey" TEXT NOT NULL,
    "subjectLine" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EmailSubject_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "SubjectHistory" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "subscriberId" TEXT NOT NULL,
    "emailSubjectId" TEXT NOT NULL,
    "cycleNumber" INTEGER NOT NULL,
    "emailJobId" TEXT,
    "usedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubjectHistory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "EmailSubject_shopId_flowKey_key" ON "EmailSubject"("shopId", "flowKey");
CREATE INDEX IF NOT EXISTS "EmailSubject_shopId_enabled_deletedAt_sortOrder_idx" ON "EmailSubject"("shopId", "enabled", "deletedAt", "sortOrder");

CREATE UNIQUE INDEX IF NOT EXISTS "SubjectHistory_shopId_subscriberId_emailSubjectId_cycleNumber_key" ON "SubjectHistory"("shopId", "subscriberId", "emailSubjectId", "cycleNumber");
CREATE INDEX IF NOT EXISTS "SubjectHistory_shopId_subscriberId_cycleNumber_idx" ON "SubjectHistory"("shopId", "subscriberId", "cycleNumber");
CREATE INDEX IF NOT EXISTS "SubjectHistory_emailJobId_idx" ON "SubjectHistory"("emailJobId");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "EmailSubject" ADD CONSTRAINT "EmailSubject_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "SubjectHistory" ADD CONSTRAINT "SubjectHistory_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "SubjectHistory" ADD CONSTRAINT "SubjectHistory_subscriberId_fkey" FOREIGN KEY ("subscriberId") REFERENCES "Subscriber"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "SubjectHistory" ADD CONSTRAINT "SubjectHistory_emailSubjectId_fkey" FOREIGN KEY ("emailSubjectId") REFERENCES "EmailSubject"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "SubjectHistory" ADD CONSTRAINT "SubjectHistory_emailJobId_fkey" FOREIGN KEY ("emailJobId") REFERENCES "EmailJob"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "EmailJob" ADD CONSTRAINT "EmailJob_selectedSubjectId_fkey" FOREIGN KEY ("selectedSubjectId") REFERENCES "EmailSubject"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
