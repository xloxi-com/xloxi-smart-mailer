/**
 * Read-only probe for the allowlisted smoke-test customer.
 */
import { config } from "dotenv";
config();

import { PrismaClient } from "@prisma/client";

const p = new PrismaClient();

async function main() {
  const shop = await p.shop.findUnique({
    where: { shopDomain: "days-and-nights-3366.myshopify.com" },
    include: { automationSettings: true },
  });
  if (!shop) throw new Error("shop_missing");

  const sub = await p.subscriber.findFirst({
    where: {
      shopId: shop.id,
      email: { equals: "buy.daazmo@gmail.com", mode: "insensitive" },
    },
  });

  const history = sub
    ? await p.productHistory.findMany({
        where: { subscriberId: sub.id },
        select: { productId: true, cycleNumber: true, createdAt: true },
        orderBy: { createdAt: "desc" },
        take: 30,
      })
    : [];

  const recentJobs = sub
    ? await p.emailJob.findMany({
        where: { subscriberId: sub.id },
        orderBy: { createdAt: "desc" },
        take: 5,
        include: { products: { orderBy: { position: "asc" } } },
      })
    : [];

  const eligibleProducts = await p.product.count({
    where: {
      shopId: shop.id,
      eligible: true,
      deletedAt: null,
      inStock: true,
    },
  });

  const dueCount = await p.subscriber.count({
    where: {
      shopId: shop.id,
      deletedAt: null,
      eligible: true,
      isSuppressed: false,
      paused: false,
      marketingConsentState: "SUBSCRIBED",
      pendingBatchId: null,
      OR: [{ nextEmailAt: null }, { nextEmailAt: { lte: new Date() } }],
    },
  });

  console.log(
    JSON.stringify(
      {
        now: new Date().toISOString(),
        settings: {
          automationEnabled: shop.automationSettings?.automationEnabled,
          appSchedulerEnabled: shop.automationSettings?.appSchedulerEnabled,
          testMode: shop.automationSettings?.testMode,
          dryRun: shop.automationSettings?.dryRun,
          productsPerEmail: shop.automationSettings?.productsPerEmail,
          inStockOnly: shop.automationSettings?.inStockOnly,
        },
        sub: sub
          ? {
              id: sub.id,
              email: sub.email,
              nextEmailAt: sub.nextEmailAt,
              lastSuccessfulEmailAt: sub.lastSuccessfulEmailAt,
              pendingBatchId: sub.pendingBatchId,
              processedBatchId: sub.processedBatchId,
              eligible: sub.eligible,
              paused: sub.paused,
              isSuppressed: sub.isSuppressed,
              marketingConsentState: sub.marketingConsentState,
              currentCycleNumber: sub.currentCycleNumber,
              shopifyCustomerGid: sub.shopifyCustomerGid,
            }
          : null,
        historyCount: history.length,
        recentHistoryProductIds: history.map((h) => h.productId),
        recentJobs: recentJobs.map((j) => ({
          id: j.id,
          status: j.status,
          flowStatus: j.flowStatus,
          idempotencyKey: j.idempotencyKey,
          selectedSubjectFlowKey: j.selectedSubjectFlowKey,
          productCount: j.products.length,
          handles: j.products.map((pr) => pr.handle),
          createdAt: j.createdAt,
          acknowledgedAt: j.acknowledgedAt,
        })),
        eligibleProducts,
        dueCount,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => p.$disconnect());
