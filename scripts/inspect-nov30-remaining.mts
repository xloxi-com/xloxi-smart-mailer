process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION = "1";

const { default: prisma, resetPrismaClient } = await import("../app/db.server");
const { getOfflineAdmin } = await import("../app/shopify/offline-admin.server");
const { fetchCustomerFlowSnapshot } = await import(
  "../app/services/customer-tags-metafields.server"
);

const SHOP = "days-and-nights-3366.myshopify.com";
const GID = "gid://shopify/Customer/7988309098795";
const BATCH = "cmx3twvk0007qux8cb9pcle9a";
const SUB = "cmwp4c1oh0011i907k65y7t9g";

const { admin } = await getOfflineAdmin(SHOP);
const snap = await fetchCustomerFlowSnapshot(admin, SHOP, GID);
const job = await prisma.emailJob.findUnique({ where: { id: BATCH } });
const sub = await prisma.subscriber.findUnique({
  where: { id: SUB },
  select: {
    pendingBatchId: true,
    processedBatchId: true,
    nextEmailAt: true,
    isSuppressed: true,
    paused: true,
    eligible: true,
    marketingConsentState: true,
  },
});

console.log(
  JSON.stringify(
    {
      snap: snap && {
        tags: snap.tags,
        metafields: snap.metafields,
        marketingState: snap.marketingState,
      },
      job: job && {
        id: job.id,
        flowStatus: job.flowStatus,
        status: job.status,
        idempotencyKey: job.idempotencyKey,
        createdAt: job.createdAt,
        selectedSubjectFlowKey: job.selectedSubjectFlowKey,
        productCount: Array.isArray(job.products) ? job.products.length : null,
      },
      sub,
    },
    null,
    2,
  ),
);

resetPrismaClient();
