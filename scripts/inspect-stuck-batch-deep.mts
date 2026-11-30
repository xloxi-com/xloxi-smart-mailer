process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION = "1";

const { default: prisma, resetPrismaClient } = await import("../app/db.server");
const { getOfflineAdmin } = await import("../app/shopify/offline-admin.server");
const { fetchCustomerFlowSnapshot } = await import(
  "../app/services/customer-tags-metafields.server"
);
const { adminGraphql } = await import("../app/shopify/admin-graphql.server");

const SHOP = "days-and-nights-3366.myshopify.com";
const BATCH = "cmx3twvk0007qux8cb9pcle9a";
const GID = "gid://shopify/Customer/7988309098795";

const { admin } = await getOfflineAdmin(SHOP);
const snap = await fetchCustomerFlowSnapshot(admin, SHOP, GID);
const job = await prisma.emailJob.findUnique({
  where: { id: BATCH },
  include: { products: true },
});
const sub = await prisma.subscriber.findUnique({
  where: { id: "cmwp4c1oh0011i907k65y7t9g" },
});

const subject = job?.selectedSubjectId
  ? await prisma.emailSubject.findUnique({
      where: { id: job.selectedSubjectId },
    })
  : job?.selectedSubjectFlowKey
    ? await prisma.emailSubject.findFirst({
        where: { shopId: job.shopId, flowKey: job.selectedSubjectFlowKey },
      })
    : null;

const history = await prisma.productHistory.findMany({
  where: { subscriberId: "cmwp4c1oh0011i907k65y7t9g" },
  orderBy: { sentAt: "desc" },
  take: 20,
  include: {
    product: { select: { shopifyProductGid: true, handle: true } },
  },
});

const subjectHistory = await prisma.subjectHistory.findMany({
  where: { subscriberId: "cmwp4c1oh0011i907k65y7t9g" },
  orderBy: { usedAt: "desc" },
  take: 10,
});

// Compare with a successful recovery ack from same window
const sibling = await prisma.emailJob.findFirst({
  where: {
    shopId: job?.shopId,
    flowStatus: "ACKNOWLEDGED",
    createdAt: {
      gte: new Date("2026-11-30T22:00:00.000Z"),
      lte: new Date("2026-11-30T22:30:00.000Z"),
    },
    selectedSubjectFlowKey: "02",
  },
  orderBy: { createdAt: "asc" },
  select: {
    id: true,
    flowStatus: true,
    selectedSubjectFlowKey: true,
    products: true,
    createdAt: true,
    acknowledgedAt: true,
  },
});

const customerNode = await adminGraphql<{
  customer: {
    id: string;
    email: string | null;
    emailMarketingConsent: {
      marketingState: string;
      consentUpdatedAt: string | null;
    } | null;
    tags: string[];
    metafields: {
      edges: Array<{
        node: { namespace: string; key: string; value: string; type: string };
      }>;
    };
  } | null;
}>(
  admin,
  `#graphql
    query StuckCustomer($id: ID!) {
      customer(id: $id) {
        id
        email
        emailMarketingConsent { marketingState consentUpdatedAt }
        tags
        metafields(first: 20, namespace: "xloxi") {
          edges { node { namespace key value type } }
        }
      }
    }`,
  { shop: SHOP, variables: { id: GID } },
);

console.log(
  JSON.stringify(
    {
      snap,
      job: job && {
        id: job.id,
        flowStatus: job.flowStatus,
        status: job.status,
        idempotencyKey: job.idempotencyKey,
        productSnapshot: job.productSnapshot,
        products: job.products.map((p) => ({
          position: p.position,
          handle: p.handle,
          title: p.title,
          shopifyProductGid: p.shopifyProductGid,
        })),
        selectedSubjectFlowKey: job.selectedSubjectFlowKey,
        selectedSubjectLine: job.selectedSubjectLine,
        selectedSubjectCycleNumber: job.selectedSubjectCycleNumber,
        createdAt: job.createdAt,
        flowReadyAt: job.flowReadyAt,
        acknowledgedAt: job.acknowledgedAt,
        completedAt: job.completedAt,
        lastErrorCode: job.lastErrorCode,
        lastErrorMessage: job.lastErrorMessage,
        providerName: job.providerName,
        providerMessageId: job.providerMessageId,
      },
      subject: subject && {
        id: subject.id,
        flowKey: subject.flowKey,
        subjectLine: subject.subjectLine,
        enabled: subject.enabled,
      },
      sub: sub && {
        id: sub.id,
        nextEmailAt: sub.nextEmailAt,
        pendingBatchId: sub.pendingBatchId,
        processedBatchId: sub.processedBatchId,
        lastSuccessfulEmailAt: sub.lastSuccessfulEmailAt,
        lastProcessedAt: sub.lastProcessedAt,
        marketingConsentState: sub.marketingConsentState,
        eligible: sub.eligible,
        paused: sub.paused,
        isSuppressed: sub.isSuppressed,
        subjectCycleNumber: sub.subjectCycleNumber,
        currentCycleNumber: sub.currentCycleNumber,
      },
      productHistoryCount: history.length,
      recentProductHistory: history.slice(0, 8).map((h) => ({
        productGid: h.product.shopifyProductGid,
        handle: h.product.handle,
        cycle: h.cycleNumber,
        at: h.sentAt,
        emailJobId: h.emailJobId,
      })),
      subjectHistory: subjectHistory.map((h) => ({
        subjectId: h.emailSubjectId,
        cycle: h.cycleNumber,
        at: h.usedAt,
        emailJobId: h.emailJobId,
      })),
      siblingSubject02Ack: sibling,
      customer: customerNode.data.customer && {
        id: customerNode.data.customer.id,
        hasEmail: Boolean(customerNode.data.customer.email),
        marketingState:
          customerNode.data.customer.emailMarketingConsent?.marketingState ??
          null,
        tags: customerNode.data.customer.tags,
        metafields: customerNode.data.customer.metafields.edges.map(
          (e) => e.node,
        ),
      },
    },
    null,
    2,
  ),
);

resetPrismaClient();
