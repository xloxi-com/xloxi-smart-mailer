/**
 * Strictly READ-ONLY December 3, 2026 (14:00 UTC) campaign audit +
 * missed-customer recovery list preparation.
 *
 * SAFETY:
 * - Zero database writes, zero Shopify mutations, zero email sends.
 * - Excludes ACKNOWLEDGED customers AND excludes READY (delivery-uncertain)
 *   customers because missing acknowledgement does not prove email was never sent.
 * - Masks customer emails in console output.
 */
process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION = "1";

import prisma from "../app/db.server";
import { maskEmail } from "../app/services/consent.server";
import { fetchCustomerFlowSnapshot } from "../app/services/customer-tags-metafields.server";
import { XLOXI_TAG_REQUEST, hasReadyTag, hasRequestTag } from "../app/services/flow-tags.server";
import { adminGraphql } from "../app/shopify/admin-graphql.server";
import { getOfflineAdmin } from "../app/shopify/offline-admin.server";

const SHOP_DOMAIN = "days-and-nights-3366.myshopify.com";
const TARGET_CUSTOMER_GID = "gid://shopify/Customer/7211946246443";
const SLOT_FLOOR = new Date("2026-12-03T13:55:00.000Z");
const SLOT_END = new Date("2026-12-07T14:00:00.000Z");

async function fetchAllShopifyRequestTaggedGids(
  shopDomain: string,
): Promise<Map<string, string[]>> {
  const { admin } = await getOfflineAdmin(shopDomain);
  const out = new Map<string, string[]>();
  let after: string | null = null;

  for (let page = 0; page < 10; page++) {
    const { data } = await adminGraphql<{
      customers: {
        nodes: Array<{ id: string; tags: string[] }>;
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    }>(
      admin,
      `#graphql
        query ReadOnlyRequestTagged($first: Int!, $after: String, $query: String!) {
          customers(first: $first, after: $after, query: $query) {
            nodes { id tags }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      {
        shop: shopDomain,
        variables: {
          first: 50,
          after,
          query: `tag:${XLOXI_TAG_REQUEST}`,
        },
      },
    );

    for (const node of data.customers.nodes) {
      out.set(node.id, node.tags ?? []);
    }
    if (!data.customers.pageInfo.hasNextPage) break;
    after = data.customers.pageInfo.endCursor;
  }

  return out;
}

const shop = await prisma.shop.findUniqueOrThrow({
  where: { shopDomain: SHOP_DOMAIN },
  include: { automationSettings: true },
});

const { admin } = await getOfflineAdmin(SHOP_DOMAIN);

const [
  connStats,
  scheduleRun,
  webhookBreakdown,
  jobErrorBreakdown,
  allSubscribers,
  dec3Jobs,
  targetWebhooks,
  targetLiveSnapshot,
  shopifyRequestTagged,
] = await Promise.all([
  prisma.$queryRaw<
    Array<{ usename: string | null; state: string | null; cnt: number }>
  >`
    SELECT usename::text AS usename, state::text AS state, COUNT(*)::int AS cnt
    FROM pg_stat_activity
    WHERE datname = current_database()
    GROUP BY usename::text, state::text
    ORDER BY cnt DESC
  `.catch(() => []),
  prisma.scheduleRun.findUnique({
    where: {
      shopId_scheduleDate: {
        shopId: shop.id,
        scheduleDate: "2026-12-03",
      },
    },
  }),
  prisma.$queryRaw<
    Array<{
      topic: string;
      status: string;
      cnt: number;
      sample_error: string | null;
    }>
  >`
    SELECT
      topic,
      status::text AS status,
      COUNT(*)::int AS cnt,
      MIN(LEFT("lastError", 180)) AS sample_error
    FROM "WebhookEvent"
    WHERE "shopId" = ${shop.id}
      AND "createdAt" >= ${SLOT_FLOOR}
      AND "createdAt" < ${SLOT_END}
    GROUP BY topic, status
    ORDER BY cnt DESC
  `,
  prisma.$queryRaw<
    Array<{
      flow_status: string;
      job_status: string;
      err_code: string | null;
      err_msg: string | null;
      cnt: number;
    }>
  >`
    SELECT
      "flowStatus"::text AS flow_status,
      status::text AS job_status,
      "lastErrorCode" AS err_code,
      MIN(LEFT("lastErrorMessage", 180)) AS err_msg,
      COUNT(*)::int AS cnt
    FROM "EmailJob"
    WHERE "shopId" = ${shop.id}
      AND "createdAt" >= ${SLOT_FLOOR}
      AND "createdAt" < ${SLOT_END}
    GROUP BY "flowStatus", status, "lastErrorCode"
    ORDER BY cnt DESC
  `,
  prisma.subscriber.findMany({
    where: { shopId: shop.id, deletedAt: null },
    select: {
      id: true,
      shopifyCustomerGid: true,
      email: true,
      marketingConsentState: true,
      eligible: true,
      isSuppressed: true,
      paused: true,
      nextEmailAt: true,
      lastSuccessfulEmailAt: true,
      lastProcessedAt: true,
      pendingBatchId: true,
      processedBatchId: true,
      currentCycleNumber: true,
      subjectCycleNumber: true,
    },
    orderBy: { id: "asc" },
  }),
  prisma.emailJob.findMany({
    where: {
      shopId: shop.id,
      createdAt: { gte: SLOT_FLOOR, lt: SLOT_END },
    },
    include: {
      products: { orderBy: { position: "asc" } },
    },
    orderBy: { createdAt: "desc" },
  }),
  prisma.webhookEvent.findMany({
    where: {
      shopId: shop.id,
      resourceGid: TARGET_CUSTOMER_GID,
      createdAt: { gte: new Date("2026-12-03T00:00:00.000Z") },
    },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      topic: true,
      webhookId: true,
      status: true,
      attemptCount: true,
      maxAttempts: true,
      createdAt: true,
      processedAt: true,
      nextRetryAt: true,
      lastError: true,
    },
  }),
  fetchCustomerFlowSnapshot(admin, SHOP_DOMAIN, TARGET_CUSTOMER_GID),
  fetchAllShopifyRequestTaggedGids(SHOP_DOMAIN),
]);

const jobsBySub = new Map<string, typeof dec3Jobs>();
for (const j of dec3Jobs) {
  const list = jobsBySub.get(j.subscriberId) ?? [];
  list.push(j);
  jobsBySub.set(j.subscriberId, list);
}

const acknowledgedList: Array<{ subscriberId: string; customerGid: string; batchId: string }> = [];
const readyUncertainList: Array<{
  subscriberId: string;
  customerGid: string;
  batchId: string;
  flowStatus: string;
}> = [];
const pendingSelectionList: Array<{
  subscriberId: string;
  customerGid: string;
  batchId: string;
}> = [];
const ineligibleExcludedList: Array<{
  subscriberId: string;
  customerGid: string;
  reason: string;
}> = [];
const missedRecoveryList: Array<{
  subscriberId: string;
  customerGid: string;
  maskedEmail: string;
  hasStuckRequestTagOnShopify: boolean;
  failedDec3Attempts: number;
  lastDec3Error: string | null;
  nextEmailAt: string | null;
  lastSuccessfulEmailAt: string | null;
}> = [];

for (const sub of allSubscribers) {
  const subJobs = jobsBySub.get(sub.id) ?? [];
  const ackJob = subJobs.find((j) => j.flowStatus === "ACKNOWLEDGED");
  const readyJob = subJobs.find(
    (j) => j.flowStatus === "READY" || j.flowReadyAt != null,
  );
  const pendingJob = subJobs.find((j) => j.flowStatus === "PENDING");
  const failedJobs = subJobs.filter(
    (j) => j.flowStatus === "FAILED" || j.status === "FAILED",
  );

  const sendableNow =
    sub.eligible &&
    !sub.isSuppressed &&
    !sub.paused &&
    sub.marketingConsentState === "SUBSCRIBED";

  if (ackJob) {
    acknowledgedList.push({
      subscriberId: sub.id,
      customerGid: sub.shopifyCustomerGid,
      batchId: ackJob.id,
    });
    continue;
  }

  const liveTags = shopifyRequestTagged.get(sub.shopifyCustomerGid) ?? [];
  if (readyJob || hasReadyTag(liveTags)) {
    readyUncertainList.push({
      subscriberId: sub.id,
      customerGid: sub.shopifyCustomerGid,
      batchId: readyJob?.id ?? sub.pendingBatchId ?? "shopify_ready_tag",
      flowStatus: readyJob?.flowStatus ?? "SHOPIFY_READY_TAG",
    });
    continue;
  }

  if (pendingJob) {
    // PENDING without flowReadyAt and without xloxi-ready never triggered Flow B,
    // but surface separately if still active.
    pendingSelectionList.push({
      subscriberId: sub.id,
      customerGid: sub.shopifyCustomerGid,
      batchId: pendingJob.id,
    });
  }

  if (!sendableNow) {
    if (subJobs.length > 0) {
      ineligibleExcludedList.push({
        subscriberId: sub.id,
        customerGid: sub.shopifyCustomerGid,
        reason: `${sub.marketingConsentState}:suppressed=${sub.isSuppressed}:paused=${sub.paused}`,
      });
    }
    continue;
  }

  missedRecoveryList.push({
    subscriberId: sub.id,
    customerGid: sub.shopifyCustomerGid,
    maskedEmail: maskEmail(sub.email),
    hasStuckRequestTagOnShopify:
      shopifyRequestTagged.has(sub.shopifyCustomerGid) &&
      hasRequestTag(liveTags),
    failedDec3Attempts: failedJobs.length,
    lastDec3Error:
      failedJobs[0]?.lastErrorMessage ?? failedJobs[0]?.lastErrorCode ?? null,
    nextEmailAt: sub.nextEmailAt?.toISOString() ?? null,
    lastSuccessfulEmailAt: sub.lastSuccessfulEmailAt?.toISOString() ?? null,
  });
}

const targetSub = allSubscribers.find(
  (s) => s.shopifyCustomerGid === TARGET_CUSTOMER_GID,
);
const targetRecentJobs = targetSub
  ? await prisma.emailJob.findMany({
      where: { shopId: shop.id, subscriberId: targetSub.id },
      include: { products: { orderBy: { position: "asc" } } },
      orderBy: { createdAt: "desc" },
      take: 3,
    })
  : [];

const report = {
  generatedAt: new Date().toISOString(),
  readOnly: true,
  emailsSentByThisScript: 0,
  databaseConnections: connStats,
  dec3ScheduleRun: scheduleRun,
  dec3Counts: {
    expectedEligibleAudience: scheduleRun?.eligibleTotal ?? 111,
    taggedByScheduler: scheduleRun?.queued ?? null,
    acknowledgedSubscribers: acknowledgedList.length,
    readyDeliveryUncertainExcludedFromAutoRecovery: readyUncertainList.length,
    pendingPreReadyJobs: pendingSelectionList.length,
    failedOnlySubscribers: missedRecoveryList.filter(
      (m) => m.failedDec3Attempts > 0,
    ).length,
    missedEligibleSafeForMerchantApprovedRecovery: missedRecoveryList.length,
    missedWithStuckRequestTagOnShopify: missedRecoveryList.filter(
      (m) => m.hasStuckRequestTagOnShopify,
    ).length,
    missedNeverTaggedOrTagCleared: missedRecoveryList.filter(
      (m) => !m.hasStuckRequestTagOnShopify,
    ).length,
    totalShopifyCustomersCurrentlyWithRequestTag: shopifyRequestTagged.size,
  },
  dec3JobBreakdown: jobErrorBreakdown,
  dec3WebhookBreakdown: webhookBreakdown,
  targetCustomerInvestigation: {
    customerGid: TARGET_CUSTOMER_GID,
    subscriber: targetSub
      ? {
          id: targetSub.id,
          maskedEmail: maskEmail(targetSub.email),
          marketingConsentState: targetSub.marketingConsentState,
          eligible: targetSub.eligible,
          isSuppressed: targetSub.isSuppressed,
          paused: targetSub.paused,
          nextEmailAt: targetSub.nextEmailAt?.toISOString() ?? null,
          lastSuccessfulEmailAt:
            targetSub.lastSuccessfulEmailAt?.toISOString() ?? null,
          lastProcessedAt: targetSub.lastProcessedAt?.toISOString() ?? null,
          pendingBatchId: targetSub.pendingBatchId,
          processedBatchId: targetSub.processedBatchId,
        }
      : null,
    shopifyLiveSnapshot: targetLiveSnapshot,
    dec3JobsCreated: (targetSub ? jobsBySub.get(targetSub.id) ?? [] : []).map(
      (j) => ({
        id: j.id,
        status: j.status,
        flowStatus: j.flowStatus,
        createdAt: j.createdAt.toISOString(),
        flowReadyAt: j.flowReadyAt?.toISOString() ?? null,
        acknowledgedAt: j.acknowledgedAt?.toISOString() ?? null,
        selectedSubjectFlowKey: j.selectedSubjectFlowKey,
        products: j.products.map((p) => ({
          position: p.position,
          title: p.title,
          handle: p.handle,
        })),
        lastErrorCode: j.lastErrorCode,
        lastErrorMessage: j.lastErrorMessage,
      }),
    ),
    mostRecentHistoricalBatch: targetRecentJobs[0]
      ? {
          id: targetRecentJobs[0].id,
          flowStatus: targetRecentJobs[0].flowStatus,
          createdAt: targetRecentJobs[0].createdAt.toISOString(),
          acknowledgedAt:
            targetRecentJobs[0].acknowledgedAt?.toISOString() ?? null,
          selectedSubjectFlowKey: targetRecentJobs[0].selectedSubjectFlowKey,
          products: targetRecentJobs[0].products.map((p) => p.handle),
        }
      : null,
    dec3Webhooks: targetWebhooks,
  },
  readyDeliveryUncertainExcluded: readyUncertainList,
  missedCustomerRecoveryCandidates: missedRecoveryList,
};

console.log(JSON.stringify(report, null, 2));
await prisma.$disconnect();
