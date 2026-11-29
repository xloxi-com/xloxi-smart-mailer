import { PrismaClient } from "../app/generated/prisma/index.js";

const p = new PrismaClient();
const shop = await p.shop.findUnique({
  where: { shopDomain: "days-and-nights-3366.myshopify.com" },
  include: { automationSettings: true },
});
if (!shop) throw new Error("shop_missing");
const s = shop.automationSettings;
const counts = {
  subs: await p.subscriber.count({
    where: { shopId: shop.id, deletedAt: null },
  }),
  eligible: await p.subscriber.count({
    where: {
      shopId: shop.id,
      deletedAt: null,
      eligible: true,
      isSuppressed: false,
      paused: false,
      marketingConsentState: "SUBSCRIBED",
    },
  }),
  products: await p.product.count({ where: { shopId: shop.id } }),
  eligibleProducts: await p.product.count({
    where: { shopId: shop.id, eligible: true, deletedAt: null },
  }),
  history: await p.productHistory.count({ where: { shopId: shop.id } }),
  webhooks: await p.webhookEvent.count({ where: { shopId: shop.id } }),
  jobsWith4: await p.emailJob.count({
    where: {
      shopId: shop.id,
      products: { some: { position: 3 } },
    },
  }),
};
console.log(
  JSON.stringify(
    {
      shop: shop.shopDomain,
      productsPerEmail: s?.productsPerEmail ?? null,
      automationEnabled: s?.automationEnabled ?? null,
      dryRun: s?.dryRun ?? null,
      testMode: s?.testMode ?? null,
      appSchedulerEnabled: s?.appSchedulerEnabled ?? null,
      counts,
    },
    null,
    2,
  ),
);
await p.$disconnect();
