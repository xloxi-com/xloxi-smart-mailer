/**
 * Merchant-approved resolve for one stuck READY Messaging batch.
 * Does not create a new product selection. Pulses xloxi-ready, polls ack,
 * then pins nextEmailAt to 2026-12-07T14:00:00.000Z for this recovery case.
 *
 *   MERCHANT_APPROVED=1 BATCH_ID=cmx3twvk0007qux8cb9pcle9a \
 *     npx tsx --env-file=.env scripts/resolve-stuck-ready-batch.mts
 */
process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION = "1";

if (process.env.MERCHANT_APPROVED !== "1") {
  console.error("Set MERCHANT_APPROVED=1");
  process.exit(1);
}

const BATCH = process.env.BATCH_ID ?? "cmx3twvk0007qux8cb9pcle9a";
const SHOP = "days-and-nights-3366.myshopify.com";
const POST_RECOVERY_NEXT = new Date("2026-12-07T14:00:00.000Z");
const ACK_POLL_ROUNDS = 24;
const ACK_POLL_MS = 15_000;

const { default: prisma, resetPrismaClient } = await import("../app/db.server");
const { getOfflineAdmin } = await import("../app/shopify/offline-admin.server");
const { verifyConsentBeforeSend } = await import(
  "../app/services/consent.server"
);
const { setCustomerXloxiMetafields } = await import(
  "../app/services/customer-tags-metafields.server"
);
const { XLOXI_METAFIELD_KEYS } = await import(
  "../app/services/flow-tags.server"
);
const {
  recoverOneStuckReadyBatch,
  pollStuckBatchAcknowledgement,
} = await import("../app/services/stuck-ready-recovery.server");

const shop = await prisma.shop.findUniqueOrThrow({
  where: { shopDomain: SHOP },
  include: { automationSettings: true },
});
const settings = shop.automationSettings!;
const { admin } = await getOfflineAdmin(SHOP);

const job = await prisma.emailJob.findFirst({
  where: { id: BATCH, shopId: shop.id },
  include: {
    subscriber: true,
    products: { orderBy: { position: "asc" } },
  },
});
if (!job) {
  console.error(JSON.stringify({ error: "batch_not_found", batchId: BATCH }));
  process.exit(1);
}

const consent = await verifyConsentBeforeSend(
  admin,
  SHOP,
  job.subscriber.shopifyCustomerGid,
);
if (!consent.ok) {
  console.error(
    JSON.stringify({
      error: "consent_blocked",
      reason: consent.reason,
      batchId: BATCH,
    }),
  );
  process.exit(1);
}

const before = {
  flowStatus: job.flowStatus,
  attemptCount: job.attemptCount,
  pendingBatchId: job.subscriber.pendingBatchId,
  processedBatchId: job.subscriber.processedBatchId,
  subject: job.selectedSubjectFlowKey,
  productHandles: job.products.map((p) => p.handle),
};

// Default: safe abandon/reconcile only. Unsafe pulse requires ALLOW_UNSAFE_PULSE=1
// because missing processed_batch_id does not prove Messaging never sent.
const allowUnsafePulse = process.env.ALLOW_UNSAFE_PULSE === "1";
const pulse = await recoverOneStuckReadyBatch({
  client: admin,
  shopDomain: SHOP,
  shopId: shop.id,
  batchId: BATCH,
  intervalDays: settings.intervalDays,
  force: !allowUnsafePulse,
  allowUnsafePulse,
  settleMs: 8_000,
});

let ackOutcome: string = "still_ready";
for (let round = 0; round < ACK_POLL_ROUNDS; round++) {
  await new Promise((r) => setTimeout(r, ACK_POLL_MS));
  const polled = await pollStuckBatchAcknowledgement({
    client: admin,
    shopDomain: SHOP,
    shopId: shop.id,
    batchId: BATCH,
    customerGid: job.subscriber.shopifyCustomerGid,
    subscriberId: job.subscriberId,
    intervalDays: settings.intervalDays,
  });

  console.log(
    JSON.stringify({
      round: round + 1,
      polled,
    }),
  );

  if (polled.status === "acknowledged") {
    await prisma.subscriber.update({
      where: { id: job.subscriberId },
      data: { nextEmailAt: POST_RECOVERY_NEXT },
    });
    await setCustomerXloxiMetafields(
      admin,
      SHOP,
      job.subscriber.shopifyCustomerGid,
      [
        {
          key: XLOXI_METAFIELD_KEYS.nextSelectionAt,
          type: "date_time",
          value: POST_RECOVERY_NEXT.toISOString(),
        },
      ],
    );
    ackOutcome = "acknowledged_pinned_dec7";
    break;
  }
}

const finalJob = await prisma.emailJob.findUnique({
  where: { id: BATCH },
  select: {
    flowStatus: true,
    attemptCount: true,
    acknowledgedAt: true,
    lastErrorCode: true,
    lastErrorMessage: true,
  },
});
const finalSub = await prisma.subscriber.findUnique({
  where: { id: job.subscriberId },
  select: {
    nextEmailAt: true,
    pendingBatchId: true,
    processedBatchId: true,
  },
});

console.log(
  JSON.stringify(
    {
      batchId: BATCH,
      before,
      pulse,
      ackOutcome,
      finalJob,
      finalSub: {
        nextEmailAt: finalSub?.nextEmailAt?.toISOString() ?? null,
        pendingBatchId: finalSub?.pendingBatchId ?? null,
        processedBatchId: finalSub?.processedBatchId ?? null,
      },
      flags: {
        EMAIL_SENDING_ENABLED: process.env.EMAIL_SENDING_ENABLED,
        workflowA: "OFF",
        workflowB: "ON",
      },
    },
    null,
    2,
  ),
);

resetPrismaClient();
