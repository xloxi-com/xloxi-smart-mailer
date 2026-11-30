/**
 * Merchant-approved Nov 30 recovery for missed eligible subscribers only.
 *
 *   MERCHANT_APPROVED=1 RECOVERY_EXECUTE=1 npx tsx --env-file=.env scripts/execute-nov30-recovery.mts
 *
 * - Live revalidate consent + eligibility before each customer
 * - Preserve product/subject history and existing flow idempotency keys
 * - After ACKNOWLEDGED only: set nextEmailAt + metafield to 2026-12-07T14:00:00.000Z
 * - Does not change cron, Workflow A/B, or other subscribers' schedules
 */
import { readFileSync, writeFileSync } from "node:fs";

process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION =
  process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION || "1";

if (process.env.MERCHANT_APPROVED !== "1" || process.env.RECOVERY_EXECUTE !== "1") {
  console.error(
    "Refusing to run. Set MERCHANT_APPROVED=1 RECOVERY_EXECUTE=1 explicitly.",
  );
  process.exit(1);
}

if (process.env.EMAIL_SENDING_ENABLED === "true") {
  console.error("EMAIL_SENDING_ENABLED must stay false");
  process.exit(1);
}

const { default: prisma } = await import("../app/db.server");
const { getOfflineAdmin } = await import("../app/shopify/offline-admin.server");
const { verifyConsentBeforeSend } = await import(
  "../app/services/consent.server"
);
const {
  fetchCustomerFlowSnapshot,
  setCustomerXloxiMetafields,
  tagsAdd,
} = await import("../app/services/customer-tags-metafields.server");
const { processCustomerFlowUpdate } = await import(
  "../app/services/flow-selection.server"
);
const { XLOXI_METAFIELD_KEYS, XLOXI_TAG_REQUEST } = await import(
  "../app/services/flow-tags.server"
);

const SHOP = "days-and-nights-3366.myshopify.com";
const PLAN_PATH = "tmp-nov30-recovery-plan.json";
const OUT_PATH = "tmp-nov30-recovery-result.json";
const POST_RECOVERY_NEXT = new Date("2026-12-07T14:00:00.000Z");
const SLOT = "2026-11-30T14:00:00.000Z";
const DAY_START = "2026-11-30T00:00:00.000Z";
const DAY_END = "2026-12-01T00:00:00.000Z";
const CONCURRENCY = 2;
const ACK_POLL_ROUNDS = 24;
const ACK_POLL_MS = 15_000;
const TAG_GAP_MS = 400;

type Plan = {
  recoveryAudience: Array<{
    id: string;
    shopifyCustomerGid: string;
    nextEmailAt: string | null;
  }>;
};

const plan = JSON.parse(readFileSync(PLAN_PATH, "utf8")) as Plan;

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i]!, i);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  );
  return out;
}

type RowResult = {
  id: string;
  shopifyCustomerGid: string;
  outcome:
    | "excluded"
    | "queued"
    | "acknowledged"
    | "failed"
    | "already_processed";
  reason?: string;
  batchId?: string | null;
  nextEmailAt?: string | null;
};

async function main() {
  const shop = await prisma.shop.findUnique({
    where: { shopDomain: SHOP },
    include: { automationSettings: true },
  });
  if (!shop?.automationSettings) throw new Error("shop_or_settings_missing");

  const settings = shop.automationSettings;
  if (!settings.automationEnabled || !settings.appSchedulerEnabled) {
    throw new Error("automation_or_scheduler_disabled");
  }

  const { admin } = await getOfflineAdmin(SHOP);

  // Fresh revalidation against DB + no Nov 30 job.
  const ids = plan.recoveryAudience.map((r) => r.id);
  const mirrors = await prisma.subscriber.findMany({
    where: { shopId: shop.id, id: { in: ids } },
  });
  const byId = new Map(mirrors.map((m) => [m.id, m]));

  const preflightExcluded: RowResult[] = [];
  const toProcess: typeof plan.recoveryAudience = [];

  for (const row of plan.recoveryAudience) {
    const sub = byId.get(row.id);
    if (!sub || sub.deletedAt) {
      preflightExcluded.push({
        id: row.id,
        shopifyCustomerGid: row.shopifyCustomerGid,
        outcome: "excluded",
        reason: "deleted_or_missing",
      });
      continue;
    }
    if (sub.marketingConsentState !== "SUBSCRIBED") {
      preflightExcluded.push({
        id: row.id,
        shopifyCustomerGid: row.shopifyCustomerGid,
        outcome: "excluded",
        reason: `consent:${sub.marketingConsentState}`,
      });
      continue;
    }
    if (sub.isSuppressed || sub.paused || !sub.eligible) {
      preflightExcluded.push({
        id: row.id,
        shopifyCustomerGid: row.shopifyCustomerGid,
        outcome: "excluded",
        reason: sub.isSuppressed
          ? "suppressed"
          : sub.paused
            ? "paused"
            : "ineligible",
      });
      continue;
    }
    if (sub.pendingBatchId) {
      preflightExcluded.push({
        id: row.id,
        shopifyCustomerGid: row.shopifyCustomerGid,
        outcome: "excluded",
        reason: "pending_batch",
      });
      continue;
    }
    const already = await prisma.emailJob.count({
      where: {
        shopId: shop.id,
        subscriberId: sub.id,
        createdAt: { gte: new Date(DAY_START), lt: new Date(DAY_END) },
      },
    });
    if (already > 0) {
      preflightExcluded.push({
        id: row.id,
        shopifyCustomerGid: row.shopifyCustomerGid,
        outcome: "already_processed",
        reason: "nov30_job_exists",
      });
      continue;
    }
    toProcess.push(row);
  }

  console.log(
    JSON.stringify(
      {
        phase: "preflight",
        planned: plan.recoveryAudience.length,
        toProcess: toProcess.length,
        excluded: preflightExcluded.length,
      },
      null,
      2,
    ),
  );

  const results: RowResult[] = [...preflightExcluded];

  // Phase 1 — live consent + selection (READY / queued for Workflow B)
  await mapPool(toProcess, CONCURRENCY, async (row) => {
    try {
      const live = await verifyConsentBeforeSend(
        admin,
        SHOP,
        row.shopifyCustomerGid,
      );
      if (!live.ok) {
        results.push({
          id: row.id,
          shopifyCustomerGid: row.shopifyCustomerGid,
          outcome: "excluded",
          reason: live.reason,
        });
        return;
      }

      // Reconcile any stale ack first (no new batch).
      await processCustomerFlowUpdate({
        client: admin,
        shopDomain: SHOP,
        shopId: shop.id,
        customerGid: row.shopifyCustomerGid,
        intervalDays: settings.intervalDays,
        productsPerEmail: settings.productsPerEmail,
        inStockOnly: settings.inStockOnly !== false,
        automationEnabled: true,
        testMode: false,
        forceProcess: true,
      });

      await tagsAdd(admin, SHOP, row.shopifyCustomerGid, [XLOXI_TAG_REQUEST]);
      await sleep(TAG_GAP_MS);

      const flow = await processCustomerFlowUpdate({
        client: admin,
        shopDomain: SHOP,
        shopId: shop.id,
        customerGid: row.shopifyCustomerGid,
        intervalDays: settings.intervalDays,
        productsPerEmail: settings.productsPerEmail,
        inStockOnly: settings.inStockOnly !== false,
        automationEnabled: true,
        testMode: false,
        forceProcess: true,
      });

      if (flow.status === "ready" || flow.status === "acknowledged") {
        results.push({
          id: row.id,
          shopifyCustomerGid: row.shopifyCustomerGid,
          outcome: flow.status === "acknowledged" ? "acknowledged" : "queued",
          batchId: "batchId" in flow ? flow.batchId : null,
          reason: flow.status,
        });
      } else {
        results.push({
          id: row.id,
          shopifyCustomerGid: row.shopifyCustomerGid,
          outcome: "failed",
          reason: "reason" in flow ? flow.reason : flow.status,
        });
      }
    } catch (error) {
      results.push({
        id: row.id,
        shopifyCustomerGid: row.shopifyCustomerGid,
        outcome: "failed",
        reason:
          error instanceof Error ? error.message.slice(0, 180) : "unknown_error",
      });
    }
  });

  // Phase 2 — poll Workflow B acknowledgements, then pin Dec 7 schedule
  for (let round = 0; round < ACK_POLL_ROUNDS; round++) {
    const pending = results.filter((r) => r.outcome === "queued");
    if (pending.length === 0) break;

    console.log(
      JSON.stringify({
        phase: "ack_poll",
        round: round + 1,
        pending: pending.length,
      }),
    );

    await mapPool(pending, CONCURRENCY, async (row) => {
      try {
        const snap = await fetchCustomerFlowSnapshot(
          admin,
          SHOP,
          row.shopifyCustomerGid,
        );
        const reconciled = await processCustomerFlowUpdate({
          client: admin,
          shopDomain: SHOP,
          shopId: shop.id,
          customerGid: row.shopifyCustomerGid,
          intervalDays: settings.intervalDays,
          productsPerEmail: settings.productsPerEmail,
          inStockOnly: settings.inStockOnly !== false,
          automationEnabled: true,
          testMode: false,
          forceProcess: false,
        });

        const job = row.batchId
          ? await prisma.emailJob.findFirst({
              where: { id: row.batchId, shopId: shop.id },
              select: { id: true, flowStatus: true },
            })
          : await prisma.emailJob.findFirst({
              where: { shopId: shop.id, subscriberId: row.id },
              orderBy: { createdAt: "desc" },
              select: { id: true, flowStatus: true },
            });

        const acked =
          reconciled.status === "acknowledged" ||
          job?.flowStatus === "ACKNOWLEDGED" ||
          (snap?.metafields.pendingBatchId &&
            snap.metafields.processedBatchId ===
              snap.metafields.pendingBatchId);

        if (!acked) return;

        await prisma.subscriber.update({
          where: { id: row.id },
          data: { nextEmailAt: POST_RECOVERY_NEXT },
        });
        await setCustomerXloxiMetafields(admin, SHOP, row.shopifyCustomerGid, [
          {
            key: XLOXI_METAFIELD_KEYS.nextSelectionAt,
            type: "date_time",
            value: POST_RECOVERY_NEXT.toISOString(),
          },
        ]);

        row.outcome = "acknowledged";
        row.batchId = job?.id ?? row.batchId ?? null;
        row.nextEmailAt = POST_RECOVERY_NEXT.toISOString();
        row.reason = "acked_schedule_dec7";
      } catch (error) {
        row.reason =
          error instanceof Error
            ? `ack_poll:${error.message.slice(0, 120)}`
            : "ack_poll_failed";
      }
    });

    if (results.some((r) => r.outcome === "queued")) {
      await sleep(ACK_POLL_MS);
    }
  }

  // Anyone still queued: keep pendingBatchId gate (blocks Dec 3) but do not
  // advance nextEmailAt until ack. Report as remaining.
  const counts = {
    planned: plan.recoveryAudience.length,
    processedAttempted: toProcess.length,
    excluded: results.filter((r) => r.outcome === "excluded").length,
    alreadyProcessed: results.filter((r) => r.outcome === "already_processed")
      .length,
    queued: results.filter((r) => r.outcome === "queued").length,
    acknowledged: results.filter((r) => r.outcome === "acknowledged").length,
    // Messaging "sent" = Flow ack after Workflow B Messaging action (not ESP delivery proof)
    sent: results.filter((r) => r.outcome === "acknowledged").length,
    failed: results.filter((r) => r.outcome === "failed").length,
    remaining: results.filter((r) => r.outcome === "queued").length,
  };

  // Sanity: recovered acked subscribers must be on Dec 7, others untouched by this script's schedule write.
  const ackedIds = results
    .filter((r) => r.outcome === "acknowledged")
    .map((r) => r.id);
  const scheduleCheck =
    ackedIds.length === 0
      ? []
      : await prisma.subscriber.findMany({
          where: { id: { in: ackedIds } },
          select: { id: true, nextEmailAt: true },
        });

  const report = {
    executedAt: new Date().toISOString(),
    shop: SHOP,
    missedSlotUtc: SLOT,
    postRecoveryNextEmailAt: POST_RECOVERY_NEXT.toISOString(),
    flags: {
      EMAIL_SENDING_ENABLED: process.env.EMAIL_SENDING_ENABLED,
      SCHEDULER_ENABLED: process.env.SCHEDULER_ENABLED ?? "(worker secret)",
      workflowA: "OFF",
      workflowB: "ON",
      cron: "0 14 * * MON,THU",
    },
    counts,
    scheduleCheck: scheduleCheck.map((s) => ({
      id: s.id,
      nextEmailAt: s.nextEmailAt?.toISOString() ?? null,
    })),
    results,
  };

  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ wrote: OUT_PATH, counts }, null, 2));
}

main()
  .catch((error) => {
    console.error(
      error instanceof Error ? error.stack ?? error.message : error,
    );
    process.exit(1);
  })
  .finally(async () => {
    const { resetPrismaClient } = await import("../app/db.server");
    resetPrismaClient();
  });
