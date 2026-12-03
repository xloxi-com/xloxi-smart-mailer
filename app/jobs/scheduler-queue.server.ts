/**
 * Durable Cloudflare Queues scheduler — replaces Vercel waitUntil HTTP self-chain.
 *
 * Free Plan constraints (measured against published limits):
 * - Queues: 10,000 operations/day (each send + consume ≈ 2 ops)
 * - Worker CPU: 10 ms / invocation on Free (I/O wait does not count)
 * - Cron: Monday/Thursday 14:00 UTC (`0 14 * * MON,THU` in wrangler.jsonc).
 *   Cloudflare numeric weekdays are 1=Sunday…7=Saturday; do not use 1,4.
 *
 * Design: each queue message processes one resumable tick (≤100 tags / cursor page).
 * Soft-cap / more-pages → enqueue another message with delaySeconds (durable resume).
 * SCHEDULER_ENABLED must be "true" — staging keeps it false so Vercel stays sole producer.
 */
import { logger } from "../lib/logging.server";
import {
  isSchedulerEnabled,
  type CloudflareWorkerEnv,
} from "../lib/cloudflare-env.server";
import {
  runEmailScheduler,
  SCHEDULER_CHAIN_DELAY_MS,
  SCHEDULER_MAX_CHAIN_WAIT_MS,
} from "../services/scheduler.server";
import { enqueueWebhookDrainTick } from "./webhook-queue.server";

export type SchedulerQueueMessage = {
  type: "scheduler.tick";
  shopId?: string;
  attempt?: number;
  enqueuedAt: string;
  reason?: "cron" | "continue" | "manual" | "soft_cap" | "post_wave_reconcile";
};

const MAX_ATTEMPTS = 8;

function clampDelaySeconds(delayMs: number): number {
  const sec = Math.ceil(Math.min(Math.max(delayMs, 0), SCHEDULER_MAX_CHAIN_WAIT_MS) / 1000);
  // Cloudflare Queues: delaySeconds 0..43200
  return Math.min(Math.max(sec, 0), 43_200);
}

export async function enqueueSchedulerTick(
  env: CloudflareWorkerEnv,
  message: Omit<SchedulerQueueMessage, "type" | "enqueuedAt"> & {
    delayMs?: number;
  },
): Promise<void> {
  const queue = env.SCHEDULER_QUEUE;
  if (!queue) {
    throw new Error("SCHEDULER_QUEUE binding missing");
  }
  const body: SchedulerQueueMessage = {
    type: "scheduler.tick",
    shopId: message.shopId,
    attempt: message.attempt ?? 0,
    reason: message.reason ?? "continue",
    enqueuedAt: new Date().toISOString(),
  };
  const delaySeconds = clampDelaySeconds(message.delayMs ?? SCHEDULER_CHAIN_DELAY_MS);
  await queue.send(body, { delaySeconds });
  logger.info("scheduler_queue_enqueued", {
    reason: body.reason,
    attempt: body.attempt,
    delaySeconds,
    shopId: body.shopId ?? null,
  });
}

export async function handleSchedulerCron(
  env: CloudflareWorkerEnv,
  meta: { cron: string; scheduledTime: number },
): Promise<void> {
  if (!isSchedulerEnabled(env)) {
    logger.info("scheduler_cron_skipped_disabled", {
      cron: meta.cron,
      scheduledTime: meta.scheduledTime,
    });
    return;
  }

  logger.info("scheduler_cron_fired", {
    cron: meta.cron,
    scheduledTime: meta.scheduledTime,
  });

  await enqueueSchedulerTick(env, {
    reason: "cron",
    attempt: 0,
    delayMs: 0,
  });
}

export async function handleSchedulerQueueBatch(
  batch: MessageBatch<SchedulerQueueMessage>,
  env: CloudflareWorkerEnv,
  _ctx: ExecutionContext,
): Promise<void> {
  void _ctx;
  if (!isSchedulerEnabled(env)) {
    logger.info("scheduler_queue_skipped_disabled", {
      size: batch.messages.length,
    });
    for (const msg of batch.messages) {
      msg.ack();
    }
    return;
  }

  for (const msg of batch.messages) {
    const body = msg.body;
    const attempt = body.attempt ?? 0;
    try {
      const result = await runEmailScheduler({
        shopId: body.shopId,
        // Queue path: continuation via enqueue, not HTTP self-chain
        requestUrl: undefined,
        enqueueContinuation: async (delayMs) => {
          await enqueueSchedulerTick(env, {
            shopId: body.shopId,
            attempt: 0,
            reason: delayMs > SCHEDULER_CHAIN_DELAY_MS * 2 ? "soft_cap" : "continue",
            delayMs,
          });
        },
      });

      logger.info("scheduler_queue_tick_done", {
        locked: result.locked,
        tagged: result.metrics.accepted,
        continue: result.continueUrls.length > 0,
        attempt,
        reason: body.reason ?? "continue",
      });

      // Ensure webhook consumer drains any resulting/retryable events.
      if (env.WEBHOOK_QUEUE) {
        await enqueueWebhookDrainTick(env.WEBHOOK_QUEUE, {
          delaySeconds: 3,
          reason: "scheduler_sweep",
        }).catch(() => false);
      }

      // Schedule a single post-wave reconciliation pass 2 minutes after tagging
      // finishes so any dropped customers/update webhook with stuck xloxi-request
      // is reconciled within the live campaign window.
      if (
        result.metrics.accepted > 0 &&
        result.continueUrls.length === 0 &&
        body.reason !== "post_wave_reconcile"
      ) {
        await enqueueSchedulerTick(env, {
          shopId: body.shopId,
          attempt: 0,
          reason: "post_wave_reconcile",
          delayMs: 120_000,
        }).catch(() => undefined);
      }

      msg.ack();
    } catch (error) {
      logger.error("scheduler_queue_tick_failed", {
        attempt,
        name: error instanceof Error ? error.name : "unknown",
        message:
          error instanceof Error ? error.message.slice(0, 200) : "unknown",
      });
      if (attempt + 1 >= MAX_ATTEMPTS) {
        msg.ack();
        logger.error("scheduler_queue_tick_exhausted", { attempt });
      } else {
        // Retry with exponential backoff via delayed re-enqueue + ack
        try {
          await enqueueSchedulerTick(env, {
            shopId: body.shopId,
            attempt: attempt + 1,
            reason: "continue",
            delayMs: Math.min(60_000 * 2 ** attempt, SCHEDULER_MAX_CHAIN_WAIT_MS),
          });
          msg.ack();
        } catch {
          msg.retry();
        }
      }
    }
  }
}
