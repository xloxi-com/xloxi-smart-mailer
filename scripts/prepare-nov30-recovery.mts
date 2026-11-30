/**
 * Revalidate the Monday 2026-11-30 missed audience and prepare a
 * duplicate-safe recovery plan. Does NOT tag, send, or mutate history.
 *
 *   npx tsx --env-file=.env scripts/prepare-nov30-recovery.mts
 *
 * Recovery (merchant approval required later):
 * - Audience = stillEligible only
 * - Idempotency key = flow-request:{subscriberId}:{nextEmailAt ISO}
 * - After READY, set nextEmailAt to 2026-12-07T14:00:00.000Z so the
 *   Thursday 2026-12-03 14:00 UTC campaign is not a duplicate for them
 * - Do not reset ProductHistory / SubjectHistory / cycle numbers
 * - Keep EMAIL_SENDING_ENABLED=false; Messaging via Workflow B only
 */
import { writeFileSync } from "node:fs";
import { Pool } from "pg";

const SHOP = "days-and-nights-3366.myshopify.com";
const SLOT = "2026-11-30T14:00:00.000Z";
const DAY_START = "2026-11-30T00:00:00.000Z";
const DAY_END = "2026-12-01T00:00:00.000Z";
const THURSDAY = "2026-12-03T14:00:00.000Z";
const POST_RECOVERY_NEXT = "2026-12-07T14:00:00.000Z"; // Monday after Thu

const rawUrl = process.env.DIRECT_URL || process.env.DATABASE_URL;
if (!rawUrl) throw new Error("DIRECT_URL or DATABASE_URL is required");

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

type Row = {
  id: string;
  shopifyCustomerGid: string;
  nextEmailAt: Date | null;
  currentCycleNumber: number;
  subjectCycleNumber: number;
  marketingConsentState: string;
  eligible: boolean;
  isSuppressed: boolean;
  paused: boolean;
  pendingBatchId: string | null;
  deletedAt: Date | null;
  lastSuccessfulEmailAt: Date | null;
};

try {
  const settings = await pool.query(
    `SELECT a."automationEnabled", a."appSchedulerEnabled", a."dryRun", a."testMode",
            a."productsPerEmail", a."inStockOnly"
     FROM "AutomationSettings" a
     JOIN "Shop" sh ON sh.id = a."shopId"
     WHERE sh."shopDomain" = $1`,
    [SHOP],
  );

  const candidates = await pool.query<Row>(
    `SELECT s.id, s."shopifyCustomerGid", s."nextEmailAt", s."currentCycleNumber",
            s."subjectCycleNumber", s."marketingConsentState", s.eligible,
            s."isSuppressed", s.paused, s."pendingBatchId", s."deletedAt",
            s."lastSuccessfulEmailAt"
     FROM "Subscriber" s
     JOIN "Shop" sh ON sh.id = s."shopId"
     WHERE sh."shopDomain" = $1
       AND s."deletedAt" IS NULL
       AND (s."nextEmailAt" IS NULL OR s."nextEmailAt" <= $2::timestamptz)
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

  // Original due gate as of Nov 30 (recomputed against *current* flags).
  const stillEligible = candidates.rows.filter(
    (r) =>
      r.eligible &&
      !r.isSuppressed &&
      !r.paused &&
      r.marketingConsentState === "SUBSCRIBED" &&
      r.pendingBatchId == null &&
      r.deletedAt == null,
  );

  const excluded = candidates.rows
    .filter((r) => !stillEligible.some((e) => e.id === r.id))
    .map((r) => ({
      id: r.id,
      shopifyCustomerGid: r.shopifyCustomerGid,
      reasons: [
        r.deletedAt ? "deleted" : null,
        r.marketingConsentState !== "SUBSCRIBED"
          ? `consent:${r.marketingConsentState}`
          : null,
        r.isSuppressed ? "suppressed" : null,
        r.paused ? "paused" : null,
        !r.eligible ? "ineligible" : null,
        r.pendingBatchId ? "pending_batch" : null,
      ].filter(Boolean),
    }));

  const thursdayOverlapRisk = stillEligible.filter((r) => {
    const next = r.nextEmailAt ? new Date(r.nextEmailAt) : null;
    return !next || next <= new Date(THURSDAY);
  }).length;

  const plan = {
    generatedAt: new Date().toISOString(),
    shop: SHOP,
    missedSlotUtc: SLOT,
    thursdayCampaignUtc: THURSDAY,
    execute: false,
    settings: settings.rows[0] ?? null,
    counts: {
      candidatesAsOfMissedSlot: candidates.rowCount,
      stillEligibleNow: stillEligible.length,
      excludedNow: excluded.length,
      wouldAlsoBeDueThursdayIfUnrecovered: thursdayOverlapRisk,
    },
    excluded,
    recoveryAudience: stillEligible.map((r) => ({
      id: r.id,
      shopifyCustomerGid: r.shopifyCustomerGid,
      nextEmailAt: r.nextEmailAt,
      currentCycleNumber: r.currentCycleNumber,
      subjectCycleNumber: r.subjectCycleNumber,
      idempotencyKey: `flow-request:${r.id}:${
        r.nextEmailAt
          ? new Date(r.nextEmailAt).toISOString()
          : "null"
      }`,
    })),
    safety: {
      emailSendingEnabledMustStay: false,
      workflowA: "OFF",
      workflowB: "ON",
      cron: "0 14 * * MON,THU",
      preserveProductHistory: true,
      preserveSubjectHistory: true,
      preserveCycleNumbers: true,
      afterReadySetNextEmailAt: POST_RECOVERY_NEXT,
      afterReadyReason:
        "Skip duplicate Thursday 2026-12-03 for recovered customers; normal Thursday audience is everyone else still due.",
      duplicateProtection:
        "EmailJob @@unique([shopId, idempotencyKey]) + pendingBatchId gate",
      doNotExecuteUntilMerchantApproves: true,
    },
  };

  const outPath = "tmp-nov30-recovery-plan.json";
  writeFileSync(outPath, JSON.stringify(plan, null, 2));
  console.log(
    JSON.stringify(
      {
        wrote: outPath,
        counts: plan.counts,
        execute: false,
        afterReadySetNextEmailAt: POST_RECOVERY_NEXT,
      },
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
