/**
 * Re-signal Workflow B for the one remaining READY recovery batch (no new job).
 *   MERCHANT_APPROVED=1 npx tsx --env-file=.env scripts/kick-nov30-remaining.mts
 */
process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION = "1";

if (process.env.MERCHANT_APPROVED !== "1") {
  console.error("Set MERCHANT_APPROVED=1");
  process.exit(1);
}

const { default: prisma, resetPrismaClient } = await import("../app/db.server");
const { getOfflineAdmin } = await import("../app/shopify/offline-admin.server");
const {
  fetchCustomerFlowSnapshot,
  setCustomerXloxiMetafields,
  tagsAdd,
  tagsRemove,
} = await import("../app/services/customer-tags-metafields.server");
const { processCustomerFlowUpdate } = await import(
  "../app/services/flow-selection.server"
);
const { XLOXI_METAFIELD_KEYS, XLOXI_TAG_READY } = await import(
  "../app/services/flow-tags.server"
);

const SHOP = "days-and-nights-3366.myshopify.com";
const POST_RECOVERY_NEXT = new Date("2026-12-07T14:00:00.000Z");
const GID = "gid://shopify/Customer/7988309098795";
const BATCH = "cmx3twvk0007qux8cb9pcle9a";
const SUB = "cmwp4c1oh0011i907k65y7t9g";
const ACK_POLL_ROUNDS = 24;
const ACK_POLL_MS = 15_000;

const shop = await prisma.shop.findUniqueOrThrow({
  where: { shopDomain: SHOP },
  include: { automationSettings: true },
});
const settings = shop.automationSettings!;
const { admin } = await getOfflineAdmin(SHOP);

const before = await fetchCustomerFlowSnapshot(admin, SHOP, GID);
const jobBefore = await prisma.emailJob.findUnique({
  where: { id: BATCH },
  select: { flowStatus: true, selectedSubjectFlowKey: true },
});

// Ensure pending_batch_id stays on the existing READY job, then pulse xloxi-ready
// so Workflow B re-fires without minting a new batch / idempotency key.
let kick: { status: string; detail?: string } = {
  status: "skipped",
  detail: "job_not_ready",
};
if (jobBefore?.flowStatus === "READY") {
  await setCustomerXloxiMetafields(admin, SHOP, GID, [
    {
      key: XLOXI_METAFIELD_KEYS.pendingBatchId,
      type: "single_line_text_field",
      value: BATCH,
    },
    ...(jobBefore.selectedSubjectFlowKey
      ? [
          {
            key: XLOXI_METAFIELD_KEYS.subjectId,
            type: "single_line_text_field" as const,
            value: jobBefore.selectedSubjectFlowKey,
          },
        ]
      : []),
  ]);
  await tagsRemove(admin, SHOP, GID, [XLOXI_TAG_READY]);
  await new Promise((r) => setTimeout(r, 2000));
  await tagsAdd(admin, SHOP, GID, [XLOXI_TAG_READY]);
  kick = { status: "ready_pulsed", detail: BATCH };
}

let outcome = "still_queued";
for (let round = 0; round < ACK_POLL_ROUNDS; round++) {
  await new Promise((r) => setTimeout(r, ACK_POLL_MS));
  const snap = await fetchCustomerFlowSnapshot(admin, SHOP, GID);
  const reconciled = await processCustomerFlowUpdate({
    client: admin,
    shopDomain: SHOP,
    shopId: shop.id,
    customerGid: GID,
    intervalDays: settings.intervalDays,
    productsPerEmail: settings.productsPerEmail,
    inStockOnly: settings.inStockOnly !== false,
    automationEnabled: true,
    testMode: false,
    forceProcess: false,
  });
  const job = await prisma.emailJob.findUnique({
    where: { id: BATCH },
    select: { flowStatus: true },
  });
  const acked =
    reconciled.status === "acknowledged" ||
    job?.flowStatus === "ACKNOWLEDGED" ||
    (snap?.metafields.pendingBatchId &&
      snap.metafields.processedBatchId === snap.metafields.pendingBatchId);

  console.log(
    JSON.stringify({
      round: round + 1,
      reconciled,
      jobStatus: job?.flowStatus ?? null,
      pending: snap?.metafields.pendingBatchId ?? null,
      processed: snap?.metafields.processedBatchId ?? null,
      tags: snap?.tags ?? [],
    }),
  );

  if (acked) {
    await prisma.subscriber.update({
      where: { id: SUB },
      data: { nextEmailAt: POST_RECOVERY_NEXT },
    });
    await setCustomerXloxiMetafields(admin, SHOP, GID, [
      {
        key: XLOXI_METAFIELD_KEYS.nextSelectionAt,
        type: "date_time",
        value: POST_RECOVERY_NEXT.toISOString(),
      },
    ]);
    outcome = "acknowledged_pinned_dec7";
    break;
  }
}

const finalSub = await prisma.subscriber.findUnique({
  where: { id: SUB },
  select: { nextEmailAt: true, pendingBatchId: true, processedBatchId: true },
});
const finalJob = await prisma.emailJob.findUnique({
  where: { id: BATCH },
  select: { flowStatus: true },
});

console.log(
  JSON.stringify(
    {
      beforeTags: before?.tags ?? [],
      beforeMeta: before?.metafields ?? null,
      kick,
      outcome,
      finalSub: {
        nextEmailAt: finalSub?.nextEmailAt?.toISOString() ?? null,
        pendingBatchId: finalSub?.pendingBatchId ?? null,
        processedBatchId: finalSub?.processedBatchId ?? null,
      },
      finalJobStatus: finalJob?.flowStatus ?? null,
    },
    null,
    2,
  ),
);

resetPrismaClient();
