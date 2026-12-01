/**
 * One-time nextEmailAt alignment for the 2026-12-03 Mon/Thu campaign.
 *
 * - Pulls recovery audience stamped to 2026-12-07T14:00:00.000Z back onto Dec 3.
 * - Normalizes same-day first-send stagger to the canonical 14:00 UTC slot.
 * - Does NOT reset product/subject history, create jobs, or send email.
 */
import prisma from "../app/db.server.ts";

const SHOP_DOMAIN = "days-and-nights-3366.myshopify.com";
const CAMPAIGN_AT = new Date("2026-12-03T14:00:00.000Z");
const RECOVERY_SKIP_AT = new Date("2026-12-07T14:00:00.000Z");
const DAY_START = new Date("2026-12-03T00:00:00.000Z");
const DAY_END = new Date("2026-12-04T00:00:00.000Z");

const shop = await prisma.shop.findFirst({
  where: { shopDomain: SHOP_DOMAIN, uninstalledAt: null },
  select: { id: true, shopDomain: true },
});
if (!shop) {
  console.log("shop_missing");
  process.exit(1);
}

const eligibleWhere = {
  shopId: shop.id,
  deletedAt: null,
  eligible: true,
  isSuppressed: false,
  paused: false,
  marketingConsentState: "SUBSCRIBED" as const,
  pendingBatchId: null,
};

const beforeDue = await prisma.subscriber.count({
  where: {
    ...eligibleWhere,
    OR: [{ nextEmailAt: null }, { nextEmailAt: { lt: RECOVERY_SKIP_AT } }],
  },
});

const recovery = await prisma.subscriber.updateMany({
  where: {
    ...eligibleWhere,
    nextEmailAt: RECOVERY_SKIP_AT,
  },
  data: { nextEmailAt: CAMPAIGN_AT },
});

const stagger = await prisma.subscriber.updateMany({
  where: {
    ...eligibleWhere,
    nextEmailAt: {
      gt: CAMPAIGN_AT,
      lt: DAY_END,
      gte: DAY_START,
    },
  },
  data: { nextEmailAt: CAMPAIGN_AT },
});

const afterDue = await prisma.subscriber.count({
  where: {
    ...eligibleWhere,
    OR: [{ nextEmailAt: null }, { nextEmailAt: { lt: RECOVERY_SKIP_AT } }],
  },
});

const eligibleTotal = await prisma.subscriber.count({ where: eligibleWhere });
const stillFuture = await prisma.subscriber.count({
  where: {
    ...eligibleWhere,
    nextEmailAt: { gte: RECOVERY_SKIP_AT },
  },
});

console.log(
  JSON.stringify(
    {
      shopDomain: shop.shopDomain,
      campaignAt: CAMPAIGN_AT.toISOString(),
      eligibleTotal,
      beforeDue,
      recoveryMovedToDec3: recovery.count,
      sameDayStaggerNormalized: stagger.count,
      afterDue,
      stillFutureOrNextSlot: stillFuture,
      historyReset: false,
      emailsSent: false,
    },
    null,
    2,
  ),
);

await prisma.$disconnect();
