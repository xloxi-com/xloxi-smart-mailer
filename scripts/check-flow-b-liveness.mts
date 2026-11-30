process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION = "1";

const { default: prisma, resetPrismaClient } = await import("../app/db.server");

const since = new Date("2026-11-30T22:00:00.000Z");
const [ready, ackAfter, recentAck, failed] = await Promise.all([
  prisma.emailJob.count({ where: { flowStatus: "READY" } }),
  prisma.emailJob.count({
    where: {
      flowStatus: "ACKNOWLEDGED",
      acknowledgedAt: { gte: since },
    },
  }),
  prisma.emailJob.findMany({
    where: { flowStatus: "ACKNOWLEDGED", acknowledgedAt: { gte: since } },
    orderBy: { acknowledgedAt: "desc" },
    take: 5,
    select: {
      id: true,
      acknowledgedAt: true,
      flowReadyAt: true,
      selectedSubjectFlowKey: true,
    },
  }),
  prisma.emailJob.count({
    where: {
      OR: [{ flowStatus: "FAILED" }, { status: "FAILED" }],
      updatedAt: { gte: since },
    },
  }),
]);

const lastAck = recentAck[0]?.acknowledgedAt ?? null;
const minutesSinceLastAck = lastAck
  ? Math.round((Date.now() - lastAck.getTime()) / 60000)
  : null;

console.log(
  JSON.stringify(
    {
      readyOpen: ready,
      acknowledgedSinceRecoveryWindow: ackAfter,
      failedSince: failed,
      minutesSinceLastAck,
      recentAcks: recentAck.map((r) => ({
        id: r.id,
        subject: r.selectedSubjectFlowKey,
        readyAt: r.flowReadyAt?.toISOString() ?? null,
        ackedAt: r.acknowledgedAt?.toISOString() ?? null,
        readyToAckSec:
          r.flowReadyAt && r.acknowledgedAt
            ? Math.round(
                (r.acknowledgedAt.getTime() - r.flowReadyAt.getTime()) / 1000,
              )
            : null,
      })),
    },
    null,
    2,
  ),
);

resetPrismaClient();
