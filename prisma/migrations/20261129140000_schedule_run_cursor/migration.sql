-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "ScheduleRunStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'DEFERRED', 'FAILED');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "ScheduleRun" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "scheduleDate" TEXT NOT NULL,
    "status" "ScheduleRunStatus" NOT NULL DEFAULT 'PENDING',
    "cursorSubscriberId" TEXT,
    "cursorNextEmailAt" TEXT,
    "pageSize" INTEGER NOT NULL DEFAULT 100,
    "eligibleTotal" INTEGER NOT NULL DEFAULT 0,
    "queued" INTEGER NOT NULL DEFAULT 0,
    "processing" INTEGER NOT NULL DEFAULT 0,
    "acknowledged" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "deferred" INTEGER NOT NULL DEFAULT 0,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "nextAttemptAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ScheduleRun_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ScheduleRun_shopId_scheduleDate_key" ON "ScheduleRun"("shopId", "scheduleDate");
CREATE INDEX IF NOT EXISTS "ScheduleRun_shopId_status_nextAttemptAt_idx" ON "ScheduleRun"("shopId", "status", "nextAttemptAt");
CREATE INDEX IF NOT EXISTS "ScheduleRun_status_nextAttemptAt_idx" ON "ScheduleRun"("status", "nextAttemptAt");

DO $$ BEGIN
  ALTER TABLE "ScheduleRun" ADD CONSTRAINT "ScheduleRun_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
