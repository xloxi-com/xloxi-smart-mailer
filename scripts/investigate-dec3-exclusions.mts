import prisma from "../app/db.server.ts";

const shop = await prisma.shop.findFirst({
  where: { shopDomain: "days-and-nights-3366.myshopify.com" },
  include: { automationSettings: true },
});
if (!shop) {
  console.log("shop_missing");
  process.exit(1);
}

const campaignAt = new Date("2026-12-03T14:00:00.000Z");
const recoveryTarget = new Date("2026-12-07T14:00:00.000Z");

const eligible = await prisma.subscriber.findMany({
  where: {
    shopId: shop.id,
    deletedAt: null,
    eligible: true,
    isSuppressed: false,
    paused: false,
    marketingConsentState: "SUBSCRIBED",
  },
  select: {
    id: true,
    shopifyCustomerGid: true,
    nextEmailAt: true,
    pendingBatchId: true,
    lastSuccessfulEmailAt: true,
    lastProcessedAt: true,
  },
  orderBy: { nextEmailAt: "asc" },
});

const withPending = eligible.filter((s) => s.pendingBatchId);
const due = eligible.filter(
  (s) =>
    !s.pendingBatchId &&
    (s.nextEmailAt == null || s.nextEmailAt.getTime() <= campaignAt.getTime()),
);
const future = eligible.filter(
  (s) =>
    !s.pendingBatchId &&
    s.nextEmailAt != null &&
    s.nextEmailAt.getTime() > campaignAt.getTime(),
);
const recoveryLike = future.filter(
  (s) => s.nextEmailAt!.getTime() === recoveryTarget.getTime(),
);
const otherFuture = future.filter(
  (s) => s.nextEmailAt!.getTime() !== recoveryTarget.getTime(),
);

const byNext = new Map<string, number>();
for (const s of future) {
  const k = s.nextEmailAt!.toISOString();
  byNext.set(k, (byNext.get(k) || 0) + 1);
}

console.log(
  JSON.stringify(
    {
      productsPerEmail: shop.automationSettings?.productsPerEmail,
      intervalDays: shop.automationSettings?.intervalDays,
      eligibleCount: eligible.length,
      withPending: withPending.length,
      dueCount: due.length,
      futureCount: future.length,
      recoveryLikeDec7: recoveryLike.length,
      otherFutureCount: otherFuture.length,
      futureBuckets: Object.fromEntries(byNext),
      otherFutureSample: otherFuture.map((s) => ({
        gidSuffix: s.shopifyCustomerGid.slice(-8),
        nextEmailAt: s.nextEmailAt?.toISOString() ?? null,
        lastSuccessfulEmailAt: s.lastSuccessfulEmailAt?.toISOString() ?? null,
        lastProcessedAt: s.lastProcessedAt?.toISOString() ?? null,
      })),
    },
    null,
    2,
  ),
);

await prisma.$disconnect();
