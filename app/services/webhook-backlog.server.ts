/**
 * Safely clear stuck webhook backlog without running Flow selection.
 *
 * Old PENDING/PROCESSING rows accumulated when Vercel froze fire-and-forget
 * work and when CUSTOMERS_UPDATE was skipped as unhandled_topic.
 * Replaying them can race with live tags; draining to SKIPPED is safe.
 * Product/customer mirrors catch up via new webhooks + Sync Now / daily drain
 * of *recent* events only in the jobs worker.
 */
import prisma from "../db.server";
import { WebhookEventStatus } from "../lib/prisma.server";
import { logger } from "../lib/logging.server";

export async function drainStaleWebhookBacklog(options?: {
  /** Events created before now - olderThanMs are drained. Default 2 hours. */
  olderThanMs?: number;
}): Promise<{ drained: number; cutoff: string }> {
  const olderThanMs = options?.olderThanMs ?? 2 * 60 * 60 * 1000;
  const cutoff = new Date(Date.now() - olderThanMs);

  const result = await prisma.webhookEvent.updateMany({
    where: {
      status: {
        in: [WebhookEventStatus.PENDING, WebhookEventStatus.PROCESSING],
      },
      createdAt: { lt: cutoff },
    },
    data: {
      status: WebhookEventStatus.SKIPPED,
      processedAt: new Date(),
      lastError: "stale_backlog_drained",
      leaseOwner: null,
      leaseExpiresAt: null,
      nextRetryAt: null,
    },
  });

  logger.info("webhook_stale_backlog_drained", {
    drained: result.count,
    cutoff: cutoff.toISOString(),
  });

  return { drained: result.count, cutoff: cutoff.toISOString() };
}
