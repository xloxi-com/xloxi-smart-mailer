/**
 * Read-only production stability verification (no bulk tagging / no sends).
 *   npx tsx --env-file=.env scripts/verify-production-stability.mts
 */
process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION = "1";

import { readFileSync } from "node:fs";

const { default: prisma, resetPrismaClient } = await import("../app/db.server");
const { getOfflineAdmin } = await import("../app/shopify/offline-admin.server");
const { fetchCustomerFlowSnapshot } = await import(
  "../app/services/customer-tags-metafields.server"
);
const { decideStuckReadyAction } = await import(
  "../app/services/stuck-ready-recovery.server"
);
const { MarketingConsentState } = await import("../app/lib/prisma.server");

const SHOP = "days-and-nights-3366.myshopify.com";
const ABANDONED = "cmx3twvk0007qux8cb9pcle9a";
const CUSTOMER = "gid://shopify/Customer/7988309098795";
const SUB = "cmwp4c1oh0011i907k65y7t9g";
const DEC7 = "2026-12-07T14:00:00.000Z";
const HEALTH =
  "https://xloxi-smart-mailer.nirojannirojan68.workers.dev/health";

const shop = await prisma.shop.findUniqueOrThrow({
  where: { shopDomain: SHOP },
  include: { automationSettings: true },
});

let recoveryIds: string[] = [];
try {
  const report = JSON.parse(
    readFileSync("tmp-nov30-recovery-result.json", "utf8"),
  );
  recoveryIds = (report.results ?? [])
    .filter((r: { outcome: string }) => r.outcome === "acknowledged")
    .map((r: { id: string }) => r.id);
} catch {
  recoveryIds = [];
}

const ackedJobs = await prisma.emailJob.findMany({
  where: {
    shopId: shop.id,
    flowStatus: "ACKNOWLEDGED",
    acknowledgedAt: {
      gte: new Date("2026-11-30T22:00:00.000Z"),
      lte: new Date("2026-11-30T23:00:00.000Z"),
    },
  },
  select: { id: true, subscriberId: true, flowStatus: true },
});

const abandoned = await prisma.emailJob.findUnique({
  where: { id: ABANDONED },
  select: {
    flowStatus: true,
    status: true,
    lastErrorCode: true,
    lastErrorMessage: true,
    acknowledgedAt: true,
  },
});
const abandonedSub = await prisma.subscriber.findUnique({
  where: { id: SUB },
  select: {
    nextEmailAt: true,
    pendingBatchId: true,
    processedBatchId: true,
    subjectCycleNumber: true,
    currentCycleNumber: true,
  },
});
const productHistory = await prisma.productHistory.count({
  where: { emailJobId: ABANDONED },
});
const subjectHistory = await prisma.subjectHistory.count({
  where: { emailJobId: ABANDONED },
});

const { admin } = await getOfflineAdmin(SHOP);
const snap = await fetchCustomerFlowSnapshot(admin, SHOP, CUSTOMER);

const readyOpen = await prisma.emailJob.count({
  where: { shopId: shop.id, flowStatus: "READY" },
});

const decisionSample = decideStuckReadyAction({
  now: new Date("2026-12-01T01:00:00.000Z"),
  flowReadyAt: new Date("2026-11-30T22:00:00.000Z"),
  attemptCount: 0,
  lastErrorCode: null,
  updatedAt: new Date("2026-11-30T22:00:00.000Z"),
  shopifyPending: "x",
  shopifyProcessed: null,
  batchId: "x",
  marketingState: "SUBSCRIBED",
  mirrorConsent: MarketingConsentState.SUBSCRIBED,
  isSuppressed: false,
  paused: false,
  eligible: true,
});

const healthResponses = await Promise.all(
  Array.from({ length: 12 }, async (_, i) => {
    const started = Date.now();
    try {
      const res = await fetch(HEALTH, { signal: AbortSignal.timeout(15_000) });
      const body = (await res.json()) as Record<string, unknown>;
      return {
        i,
        ok: res.ok,
        ms: Date.now() - started,
        schedulerEnabled: body.schedulerEnabled,
        emailSendingEnabled: body.emailSendingEnabled,
        status: body.status,
      };
    } catch (error) {
      return {
        i,
        ok: false,
        ms: Date.now() - started,
        error: error instanceof Error ? error.name : "fetch_failed",
      };
    }
  }),
);

const settings = shop.automationSettings;

console.log(
  JSON.stringify(
    {
      shop: SHOP,
      flags: {
        EMAIL_SENDING_ENABLED: process.env.EMAIL_SENDING_ENABLED,
        automationEnabled: settings?.automationEnabled ?? null,
        appSchedulerEnabled: settings?.appSchedulerEnabled ?? null,
        testMode: settings?.testMode ?? null,
        productsPerEmail: settings?.productsPerEmail ?? null,
      },
      recoveryAckedInReport: recoveryIds.length,
      recoveryAckedJobsInDb: ackedJobs.length,
      recoveryAckedStillAcknowledged: ackedJobs.every(
        (j) => j.flowStatus === "ACKNOWLEDGED",
      ),
      abandonedBatch: abandoned,
      abandonedSubscriber: {
        nextEmailAt: abandonedSub?.nextEmailAt?.toISOString() ?? null,
        pendingBatchId: abandonedSub?.pendingBatchId ?? null,
        processedBatchId: abandonedSub?.processedBatchId ?? null,
        subjectCycleNumber: abandonedSub?.subjectCycleNumber ?? null,
        currentCycleNumber: abandonedSub?.currentCycleNumber ?? null,
        onDec7: abandonedSub?.nextEmailAt?.toISOString() === DEC7,
      },
      history: {
        productHistoryForAbandonedBatch: productHistory,
        subjectHistoryForAbandonedBatch: subjectHistory,
      },
      customerSnap: snap && {
        marketingState: snap.marketingState,
        hasReady: snap.tags.includes("xloxi-ready"),
        pickCount: snap.tags.filter((t) => t.startsWith("xloxi-pick:")).length,
        pendingBatchId: snap.metafields.pendingBatchId,
        processedBatchId: snap.metafields.processedBatchId,
        nextSelectionAt: snap.metafields.nextSelectionAt,
        subjectId: snap.metafields.subjectId,
      },
      readyOpen,
      autoRecoveryPolicy: decisionSample,
      healthConcurrent: {
        total: healthResponses.length,
        ok: healthResponses.filter((r) => r.ok).length,
        maxMs: Math.max(...healthResponses.map((r) => r.ms)),
        samples: healthResponses.slice(0, 3),
      },
    },
    null,
    2,
  ),
);

resetPrismaClient();
