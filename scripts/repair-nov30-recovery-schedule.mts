/**
 * Finish Nov 30 recovery: pin Dec 7 for acked misses + one more ack pass.
 *   MERCHANT_APPROVED=1 npx tsx --env-file=.env scripts/repair-nov30-recovery-schedule.mts
 */
process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION = "1";

if (process.env.MERCHANT_APPROVED !== "1") {
  console.error("Set MERCHANT_APPROVED=1");
  process.exit(1);
}

const { default: prisma, resetPrismaClient } = await import("../app/db.server");
const { getOfflineAdmin } = await import("../app/shopify/offline-admin.server");
const { setCustomerXloxiMetafields } = await import(
  "../app/services/customer-tags-metafields.server"
);
const { processCustomerFlowUpdate } = await import(
  "../app/services/flow-selection.server"
);
const { XLOXI_METAFIELD_KEYS } = await import("../app/services/flow-tags.server");

const SHOP = "days-and-nights-3366.myshopify.com";
const POST_RECOVERY_NEXT = new Date("2026-12-07T14:00:00.000Z");
const PIN_IDS = [
  "cmwzku2wm006fjm087ne9q5f5",
  "cmwp4c1g4000ri907xmkhrjib",
];
const QUEUED = {
  id: "cmwp4c1oh0011i907k65y7t9g",
  shopifyCustomerGid: "gid://shopify/Customer/7988309098795",
  batchId: "cmx3twvk0007qux8cb9pcle9a",
};

const shop = await prisma.shop.findUniqueOrThrow({
  where: { shopDomain: SHOP },
  include: { automationSettings: true },
});
const { admin } = await getOfflineAdmin(SHOP);
const settings = shop.automationSettings!;

async function pinDec7(subscriberId: string, customerGid: string) {
  await prisma.subscriber.update({
    where: { id: subscriberId },
    data: { nextEmailAt: POST_RECOVERY_NEXT },
  });
  await setCustomerXloxiMetafields(admin, SHOP, customerGid, [
    {
      key: XLOXI_METAFIELD_KEYS.nextSelectionAt,
      type: "date_time",
      value: POST_RECOVERY_NEXT.toISOString(),
    },
  ]);
}

const pinRows = await prisma.subscriber.findMany({
  where: { id: { in: PIN_IDS } },
  select: { id: true, shopifyCustomerGid: true, nextEmailAt: true },
});
for (const row of pinRows) {
  await pinDec7(row.id, row.shopifyCustomerGid);
}

const flow = await processCustomerFlowUpdate({
  client: admin,
  shopDomain: SHOP,
  shopId: shop.id,
  customerGid: QUEUED.shopifyCustomerGid,
  intervalDays: settings.intervalDays,
  productsPerEmail: settings.productsPerEmail,
  inStockOnly: settings.inStockOnly !== false,
  automationEnabled: true,
  testMode: false,
  forceProcess: false,
});

const job = await prisma.emailJob.findUnique({
  where: { id: QUEUED.batchId },
  select: { flowStatus: true },
});
let queuedOutcome = "still_queued";
if (flow.status === "acknowledged" || job?.flowStatus === "ACKNOWLEDGED") {
  await pinDec7(QUEUED.id, QUEUED.shopifyCustomerGid);
  queuedOutcome = "acknowledged_pinned_dec7";
}

const checkIds = [...PIN_IDS, QUEUED.id];
const check = await prisma.subscriber.findMany({
  where: { id: { in: checkIds } },
  select: {
    id: true,
    nextEmailAt: true,
    pendingBatchId: true,
    shopifyCustomerGid: true,
  },
});

console.log(
  JSON.stringify(
    {
      pinned: PIN_IDS,
      queuedFlow: flow,
      queuedJobStatus: job?.flowStatus ?? null,
      queuedOutcome,
      check: check.map((c) => ({
        id: c.id,
        nextEmailAt: c.nextEmailAt?.toISOString() ?? null,
        pendingBatchId: c.pendingBatchId,
      })),
    },
    null,
    2,
  ),
);

resetPrismaClient();
