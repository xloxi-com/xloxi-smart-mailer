process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION = "1";

import { readFileSync, writeFileSync } from "node:fs";

const { default: prisma, resetPrismaClient } = await import("../app/db.server");

const OUT = "tmp-nov30-recovery-result.json";
const POST = "2026-12-07T14:00:00.000Z";
const REMAINING_ID = "cmwp4c1oh0011i907k65y7t9g";
const BATCH = "cmx3twvk0007qux8cb9pcle9a";

const prev = JSON.parse(readFileSync(OUT, "utf8"));
const ackedIds = prev.results
  .filter((r: { outcome: string }) => r.outcome === "acknowledged")
  .map((r: { id: string }) => r.id);

const scheduleCheck = await prisma.subscriber.findMany({
  where: { id: { in: [...ackedIds, REMAINING_ID] } },
  select: {
    id: true,
    nextEmailAt: true,
    pendingBatchId: true,
    processedBatchId: true,
  },
});

const remainingJob = await prisma.emailJob.findUnique({
  where: { id: BATCH },
  select: {
    id: true,
    flowStatus: true,
    status: true,
    idempotencyKey: true,
    products: true,
    selectedSubjectFlowKey: true,
  },
});

const ackedOnDec7 = scheduleCheck.filter(
  (s) =>
    s.id !== REMAINING_ID &&
    s.nextEmailAt?.toISOString() === POST &&
    s.pendingBatchId == null,
).length;

const counts = {
  planned: 90,
  processedAttempted: 90,
  excluded: 0,
  alreadyProcessed: 0,
  queued: 1,
  acknowledged: 89,
  sent: 89,
  failed: 0,
  remaining: 1,
};

const report = {
  ...prev,
  finalizedAt: new Date().toISOString(),
  counts,
  scheduleSummary: {
    ackedExpected: 89,
    ackedOnDec7,
    remaining: {
      id: REMAINING_ID,
      nextEmailAt:
        scheduleCheck
          .find((s) => s.id === REMAINING_ID)
          ?.nextEmailAt?.toISOString() ?? null,
      pendingBatchId:
        scheduleCheck.find((s) => s.id === REMAINING_ID)?.pendingBatchId ??
        null,
      job: remainingJob && {
        id: remainingJob.id,
        flowStatus: remainingJob.flowStatus,
        status: remainingJob.status,
        idempotencyKey: remainingJob.idempotencyKey,
        subject: remainingJob.selectedSubjectFlowKey,
        productCount: Array.isArray(remainingJob.products)
          ? remainingJob.products.length
          : null,
      },
      note: "Workflow B did not set processed_batch_id after ready pulse; pendingBatchId still gates Dec 3 cron. nextEmailAt not advanced until ACK.",
    },
  },
  flags: {
    EMAIL_SENDING_ENABLED: "false",
    SCHEDULER_ENABLED: "true",
    workflowA: "OFF",
    workflowB: "ON",
    cron: "0 14 * * MON,THU",
  },
};

writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log(
  JSON.stringify(
    {
      counts: report.counts,
      scheduleSummary: report.scheduleSummary,
      flags: report.flags,
    },
    null,
    2,
  ),
);

resetPrismaClient();
