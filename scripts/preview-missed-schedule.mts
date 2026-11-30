/**
 * Read-only preview of subscribers the Monday 2026-11-30 14:00 UTC
 * scheduler tick would have selected, and who still have no EmailJob
 * created that UTC day.
 *
 * Does not write tags, jobs, history, or subjects. Does not print emails.
 *
 *   npx tsx --env-file=.env scripts/preview-missed-schedule.mts
 */
import { Pool } from "pg";

const SHOP = "days-and-nights-3366.myshopify.com";
const SLOT = "2026-11-30T14:00:00.000Z";
const DAY_START = "2026-11-30T00:00:00.000Z";
const DAY_END = "2026-12-01T00:00:00.000Z";

const rawUrl = process.env.DIRECT_URL || process.env.DATABASE_URL;
if (!rawUrl) {
  throw new Error("DIRECT_URL or DATABASE_URL is required");
}

const connectionString = rawUrl
  .replace(/([?&])sslmode=[^&]*/g, "$1")
  .replace(/[?&]$/, "");

const pool = new Pool({
  connectionString,
  max: 1,
  connectionTimeoutMillis: 15_000,
  ssl: connectionString.includes("localhost")
    ? false
    : { rejectUnauthorized: false },
});

const dueSql = `
  FROM "Subscriber" s
  JOIN "Shop" sh ON sh.id = s."shopId"
  WHERE sh."shopDomain" = $1
    AND s."deletedAt" IS NULL
    AND s.eligible = true
    AND s."isSuppressed" = false
    AND s.paused = false
    AND s."marketingConsentState" = 'SUBSCRIBED'
    AND s."pendingBatchId" IS NULL
    AND (s."nextEmailAt" IS NULL OR s."nextEmailAt" <= $2::timestamptz)
`;

try {
  const settings = await pool.query(
    `SELECT a."automationEnabled", a."appSchedulerEnabled", a."dryRun", a."testMode"
     FROM "AutomationSettings" a
     JOIN "Shop" sh ON sh.id = a."shopId"
     WHERE sh."shopDomain" = $1`,
    [SHOP],
  );
  const runs = await pool.query(
    `SELECT r."scheduleDate", r.status, r."eligibleTotal", r.queued, r.deferred, r."startedAt"
     FROM "ScheduleRun" r
     JOIN "Shop" sh ON sh.id = r."shopId"
     WHERE sh."shopDomain" = $1
       AND r."scheduleDate" IN ('2026-11-30', '2026-11-29', '2026-12-03')
     ORDER BY r."scheduleDate"`,
    [SHOP],
  );
  const jobs = await pool.query(
    `SELECT COUNT(*)::int AS jobs
     FROM "EmailJob" j
     JOIN "Shop" sh ON sh.id = j."shopId"
     WHERE sh."shopDomain" = $1
       AND j."createdAt" >= $2::timestamptz
       AND j."createdAt" < $3::timestamptz`,
    [SHOP, DAY_START, DAY_END],
  );
  const missed = await pool.query(
    `SELECT s.id, s."shopifyCustomerGid", s."nextEmailAt", s."currentCycleNumber", s."subjectCycleNumber"
     ${dueSql}
       AND NOT EXISTS (
         SELECT 1 FROM "EmailJob" j
         WHERE j."subscriberId" = s.id
           AND j."shopId" = s."shopId"
           AND j."createdAt" >= $3::timestamptz
           AND j."createdAt" < $4::timestamptz
       )
     ORDER BY s."nextEmailAt" ASC NULLS FIRST, s.id ASC`,
    [SHOP, SLOT, DAY_START, DAY_END],
  );

  const summary = {
    shop: SHOP,
    slotUtc: SLOT,
    settings: settings.rows[0] ?? null,
    scheduleRuns: runs.rows,
    emailJobsCreatedOnNov30Utc: jobs.rows[0]?.jobs ?? 0,
    missedEligibleCount: missed.rowCount,
    missed: missed.rows.map((row) => ({
      id: row.id,
      shopifyCustomerGid: row.shopifyCustomerGid,
      nextEmailAt: row.nextEmailAt,
      currentCycleNumber: row.currentCycleNumber,
      subjectCycleNumber: row.subjectCycleNumber,
    })),
    recovery:
      "Not executed. Reuse scheduler idempotency flow-request:{subscriberId}:{nextEmailAt}. Do not reset product history or subject cycles.",
  };
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await pool.end();
}
