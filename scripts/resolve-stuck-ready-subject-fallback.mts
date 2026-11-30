/**
 * Last-chance: switch subject metafield to 01 (Messaging fallback campaign),
 * pulse ready with verified remove, poll ack, pin Dec 7.
 * Does not mint a new product batch. Updates selectedSubject* on the same job.
 *
 *   MERCHANT_APPROVED=1 npx tsx --env-file=.env scripts/resolve-stuck-ready-subject-fallback.mts
 */
process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION = "1";

if (process.env.MERCHANT_APPROVED !== "1") {
  console.error("Set MERCHANT_APPROVED=1");
  process.exit(1);
}

const BATCH = "cmx3twvk0007qux8cb9pcle9a";
const SHOP = "days-and-nights-3366.myshopify.com";
const POST_RECOVERY_NEXT = new Date("2026-12-07T14:00:00.000Z");
const FALLBACK_KEY = "01";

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
  abandonStuckReadyBatch,
} = await import("../app/services/stuck-ready-recovery.server");

const shop = await prisma.shop.findUniqueOrThrow({
  where: { shopDomain: SHOP },
  include: { automationSettings: true },
});
const settings = shop.automationSettings!;
const { admin } = await getOfflineAdmin(SHOP);

const job = await prisma.emailJob.findFirstOrThrow({
  where: { id: BATCH, shopId: shop.id },
  include: { subscriber: true },
});

const consent = await verifyConsentBeforeSend(
  admin,
  SHOP,
  job.subscriber.shopifyCustomerGid,
);
if (!consent.ok) {
  console.error(JSON.stringify({ error: "consent_blocked", reason: consent.reason }));
  process.exit(1);
}

const subject01 = await prisma.emailSubject.findFirst({
  where: {
    shopId: shop.id,
    flowKey: FALLBACK_KEY,
    deletedAt: null,
    enabled: true,
  },
});
if (!subject01) {
  console.error(JSON.stringify({ error: "subject_01_missing" }));
  process.exit(1);
}

await prisma.emailJob.update({
  where: { id: BATCH },
  data: {
    selectedSubjectId: subject01.id,
    selectedSubjectFlowKey: subject01.flowKey,
    selectedSubjectLine: subject01.subjectLine,
    // keep selectedSubjectCycleNumber
  },
});

await setCustomerXloxiMetafields(admin, SHOP, job.subscriber.shopifyCustomerGid, [
  {
    key: XLOXI_METAFIELD_KEYS.subjectId,
    type: "single_line_text_field",
    value: FALLBACK_KEY,
  },
  {
    key: XLOXI_METAFIELD_KEYS.pendingBatchId,
    type: "single_line_text_field",
    value: BATCH,
  },
]);

const allowUnsafePulse = process.env.ALLOW_UNSAFE_PULSE === "1";
const pulse = await recoverOneStuckReadyBatch({
  client: admin,
  shopDomain: SHOP,
  shopId: shop.id,
  batchId: BATCH,
  intervalDays: settings.intervalDays,
  force: !allowUnsafePulse,
  allowUnsafePulse,
  settleMs: 10_000,
});

let ackOutcome = "still_ready";
for (let round = 0; round < 20; round++) {
  await new Promise((r) => setTimeout(r, 15_000));
  const polled = await pollStuckBatchAcknowledgement({
    client: admin,
    shopDomain: SHOP,
    shopId: shop.id,
    batchId: BATCH,
    customerGid: job.subscriber.shopifyCustomerGid,
    subscriberId: job.subscriberId,
    intervalDays: settings.intervalDays,
  });
  console.log(JSON.stringify({ round: round + 1, polled }));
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

let abandon = null;
if (ackOutcome === "still_ready") {
  // Flow B is not completing Messaging for this customer after verified pulses.
  // Safely release the gate without claiming a send; resume on Dec 7.
  abandon = await abandonStuckReadyBatch({
    client: admin,
    shopDomain: SHOP,
    shopId: shop.id,
    batchId: BATCH,
    nextEmailAt: POST_RECOVERY_NEXT,
    reason: "flow_b_no_ack_after_verified_pulses",
  });
  ackOutcome = "abandoned_resume_dec7";
}

const finalJob = await prisma.emailJob.findUnique({
  where: { id: BATCH },
  select: {
    flowStatus: true,
    status: true,
    selectedSubjectFlowKey: true,
    attemptCount: true,
    lastErrorCode: true,
    lastErrorMessage: true,
    acknowledgedAt: true,
  },
});
const finalSub = await prisma.subscriber.findUnique({
  where: { id: job.subscriberId },
  select: { nextEmailAt: true, pendingBatchId: true, processedBatchId: true },
});

console.log(
  JSON.stringify(
    {
      pulse,
      ackOutcome,
      abandon,
      finalJob,
      finalSub: {
        nextEmailAt: finalSub?.nextEmailAt?.toISOString() ?? null,
        pendingBatchId: finalSub?.pendingBatchId ?? null,
        processedBatchId: finalSub?.processedBatchId ?? null,
      },
    },
    null,
    2,
  ),
);

resetPrismaClient();
