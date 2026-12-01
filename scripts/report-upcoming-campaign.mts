import prisma from "../app/db.server.ts";
import {
  getUpcomingCampaignSummary,
  resolveNextCampaignAt,
} from "../app/services/upcoming-campaign.server.ts";

const now = new Date("2026-12-02T20:00:00.000Z");
const campaignAt = resolveNextCampaignAt(now);
console.log(`campaignAt=${campaignAt.toISOString()}`);

const shops = await prisma.shop.findMany({
  select: {
    id: true,
    shopDomain: true,
    timezone: true,
    uninstalledAt: true,
  },
});

for (const shop of shops) {
  if (shop.uninstalledAt) continue;
  const summary = await getUpcomingCampaignSummary({
    shopId: shop.id,
    now,
    storeTimezone: shop.timezone,
  });
  console.log(
    JSON.stringify({
      shopDomain: shop.shopDomain,
      campaignAt: summary.campaignAt,
      totalSubscribers: summary.totalSubscribers,
      totalEligibleSubscribers: summary.totalEligibleSubscribers,
      subscribersDue: summary.subscribersDue,
      expectedEmailCount: summary.expectedEmailCount,
      excludedCount: summary.excludedCount,
      exclusions: summary.exclusions,
      pendingBatchCount: summary.pendingBatchCount,
    }),
  );
}

await prisma.$disconnect();
