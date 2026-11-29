/**
 * Read-only production activation readiness probe (no sends, no mutations).
 */
import { PrismaClient } from "../app/generated/prisma/index.js";

const prisma = new PrismaClient();

async function main() {
  const shops = await prisma.shop.findMany({
    select: { id: true, shopDomain: true },
  });
  console.log(JSON.stringify({ shops }, null, 2));

  for (const shop of shops) {
    const settings = await prisma.automationSettings.findUnique({
      where: { shopId: shop.id },
    });
    const subs = await prisma.subscriber.count({
      where: { shopId: shop.id, deletedAt: null },
    });
    const eligible = await prisma.subscriber.count({
      where: {
        shopId: shop.id,
        deletedAt: null,
        eligible: true,
        isSuppressed: false,
        paused: false,
        marketingConsentState: "SUBSCRIBED",
      },
    });
    const products = await prisma.product.count({ where: { shopId: shop.id } });
    const eligibleProducts = await prisma.product.count({
      where: { shopId: shop.id, eligible: true, deletedAt: null },
    });
    const history = await prisma.productHistory.count({
      where: { shopId: shop.id },
    });

    const recentJobs = await prisma.emailJob.findMany({
      where: { shopId: shop.id },
      orderBy: { createdAt: "desc" },
      take: 8,
      select: {
        id: true,
        status: true,
        flowStatus: true,
        createdAt: true,
        subscriberId: true,
        products: {
          select: { position: true, handle: true, title: true },
          orderBy: { position: "asc" },
        },
        subscriber: {
          select: { email: true, shopifyCustomerGid: true },
        },
      },
    });

    const withFour = recentJobs.filter((j) => j.products.length === 4);
    const sample = withFour[0] ?? recentJobs[0] ?? null;

    const runs = await prisma.scheduleRun.findMany({
      where: { shopId: shop.id },
      orderBy: { createdAt: "desc" },
      take: 3,
      select: {
        id: true,
        status: true,
        scheduleDate: true,
        cursorSubscriberId: true,
        eligibleTotal: true,
        queued: true,
        processing: true,
        acknowledged: true,
        deferred: true,
        failed: true,
        createdAt: true,
        completedAt: true,
      },
    });

    // Only report production merchant shop in detail.
    if (shop.shopDomain !== "days-and-nights-3366.myshopify.com") {
      console.log(
        JSON.stringify({
          shop: shop.shopDomain,
          skipped: "non-production seed shop",
          counts: { subs, products },
        }),
      );
      continue;
    }

    console.log(
      JSON.stringify(
        {
          shop: shop.shopDomain,
          settings: {
            productsPerEmail: settings?.productsPerEmail ?? null,
            automationEnabled: settings?.automationEnabled ?? null,
            dryRun: settings?.dryRun ?? null,
            testMode: settings?.testMode ?? null,
            appSchedulerEnabled: settings?.appSchedulerEnabled ?? null,
          },
          counts: { subs, eligible, products, eligibleProducts, history },
          recentJobsSummary: recentJobs.map((j) => ({
            id: j.id,
            status: j.status,
            flowStatus: j.flowStatus,
            productCount: j.products.length,
            positions: j.products.map((p) => p.position),
            handles: j.products.map((p) => p.handle),
            createdAt: j.createdAt.toISOString(),
          })),
          fourProductJobsInSample: withFour.length,
          sampleFourOrLatest: sample
            ? {
                id: sample.id,
                status: sample.status,
                flowStatus: sample.flowStatus,
                productCount: sample.products.length,
                positions: sample.products.map((p) => p.position),
                handles: sample.products.map((p) => p.handle),
                titles: sample.products.map((p) => p.title),
                subscriberGid: sample.subscriber.shopifyCustomerGid,
                hasEmail: Boolean(sample.subscriber.email),
              }
            : null,
          scheduleRuns: runs,
        },
        null,
        2,
      ),
    );
  }
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
