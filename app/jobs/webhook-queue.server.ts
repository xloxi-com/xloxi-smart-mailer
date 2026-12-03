/**
 * Durable Cloudflare Queues webhook consumer + coalesced ingress producer + DLQ handler.
 *
 * Designed for Cloudflare Workers Free Plan (10,000 queue ops/day, 10 ms CPU/invocation)
 * and Supabase Postgres via Hyperdrive:
 * - Webhook HTTP ingress persists `WebhookEvent` and schedules a coalesced queue
 *   wake-up (`delaySeconds: 2` over a `1,000 ms` window), guaranteeing the queue
 *   consumer runs *after* every coalesced webhook has committed while keeping
 *   10,000-subscriber campaigns well inside 10,000 queue ops/day.
 * - Consumer claims due rows atomically via `FOR UPDATE SKIP LOCKED`, coalesces
 *   redundant `customers/update` events for the same `(shopDomain, resourceGid)`,
 *   processes with bounded concurrency (`2`) and wall-clock budget (`18s`), and
 *   self-schedules continuation / retry wake-ups via `delaySeconds`.
 * - Dead-letter queue handler logs + records PII-free `AuditLog` entries.
 */
import type { WebhookEvent } from "@prisma/client";
import { logger } from "../lib/logging.server";
import type { CloudflareWorkerEnv } from "../lib/cloudflare-env.server";
import { tryDurableLock } from "../services/job-queue.server";
import {
  claimDueWebhookEvents,
  countDueWebhookEvents,
  findNextWebhookWakeupAt,
  markWebhookSkipped,
  markWebhookSucceeded,
  recordWebhookDeadLetter,
  recoverStaleWebhookLeases,
  releaseWebhookLeaseToPending,
  WEBHOOK_MAX_AUTO_RETRY_AGE_MS,
} from "../services/webhook-events.server";
import { processClaimedWebhookEvent } from "./webhook-processor.server";

export const WEBHOOK_QUEUE_NAME = "xloxi-smart-mailer-webhooks";
export const WEBHOOK_DLQ_NAME = "xloxi-smart-mailer-webhooks-dlq";
export const SCHEDULER_DLQ_NAME = "xloxi-smart-mailer-scheduler-dlq";

/** Coalesce ingress wake-ups per shop for 1s, delivering at +2s (zero stranded rows). */
export const WEBHOOK_INGRESS_COALESCE_MS = 1_000;
export const WEBHOOK_INGRESS_DELAY_SECONDS = 2;

/** Bounded batch & concurrency per queue invocation (Free Plan CPU + DB pool safe). */
export const WEBHOOK_DRAIN_BATCH_SIZE = 16;
export const WEBHOOK_CONSUMER_CONCURRENCY = 2;
export const WEBHOOK_BATCH_BUDGET_MS = 18_000;
export const WEBHOOK_QUEUE_MAX_RETRIES = 5;

export type WebhookQueueMessage = {
  type: "webhook.drain" | "webhook.event";
  shopDomain?: string;
  eventId?: string;
  attempt?: number;
  reason?:
    | "ingress"
    | "duplicate_retry"
    | "backlog_continue"
    | "scheduled_retry"
    | "scheduler_sweep"
    | "manual";
  enqueuedAt: string;
};

/** Per-isolate wake-up coalescer (`shopDomain -> windowEndEpochMs`). */
const ingressWakeupUntil = new Map<string, number>();

export function resetWebhookIngressCoalescer(): void {
  ingressWakeupUntil.clear();
}

function clampQueueDelaySeconds(delaySeconds: number): number {
  return Math.min(Math.max(Math.ceil(delaySeconds), 0), 43_200);
}

/**
 * Enqueue a coalesced durable wake-up onto `WEBHOOK_QUEUE`.
 * Returns `{ queued: true, coalesced }` when `WEBHOOK_QUEUE` accepted or coalesced
 * the wake-up, or `{ queued: false }` when no queue binding is present.
 */
export async function enqueueWebhookIngressWakeup(options: {
  queue?: Queue;
  shopDomain: string;
  eventId?: string | null;
  reason?: WebhookQueueMessage["reason"];
  nowMs?: number;
  bypassCoalesce?: boolean;
}): Promise<{ queued: boolean; coalesced: boolean }> {
  const queue = options.queue;
  if (!queue) {
    return { queued: false, coalesced: false };
  }

  const nowMs = options.nowMs ?? Date.now();
  const key = options.shopDomain.toLowerCase();
  const windowUntil = ingressWakeupUntil.get(key) ?? 0;

  if (!options.bypassCoalesce && nowMs < windowUntil) {
    return { queued: true, coalesced: true };
  }

  // Optimistically set window, clear if `queue.send` throws so next request retries.
  ingressWakeupUntil.set(key, nowMs + WEBHOOK_INGRESS_COALESCE_MS);
  try {
    const body: WebhookQueueMessage = {
      type: "webhook.drain",
      shopDomain: options.shopDomain,
      eventId: options.eventId ?? undefined,
      attempt: 0,
      reason: options.reason ?? "ingress",
      enqueuedAt: new Date(nowMs).toISOString(),
    };
    await queue.send(body, {
      delaySeconds: WEBHOOK_INGRESS_DELAY_SECONDS,
    });
    return { queued: true, coalesced: false };
  } catch (error) {
    ingressWakeupUntil.delete(key);
    logger.error("webhook_queue_send_failed", {
      shop: options.shopDomain,
      name: error instanceof Error ? error.name : "unknown",
    });
    return { queued: false, coalesced: false };
  }
}

export async function enqueueWebhookDrainTick(
  queue: Queue | undefined,
  options: {
    shopDomain?: string;
    delaySeconds?: number;
    reason: WebhookQueueMessage["reason"];
    attempt?: number;
  },
): Promise<boolean> {
  if (!queue) return false;
  const body: WebhookQueueMessage = {
    type: "webhook.drain",
    shopDomain: options.shopDomain,
    attempt: options.attempt ?? 0,
    reason: options.reason,
    enqueuedAt: new Date().toISOString(),
  };
  await queue.send(body, {
    delaySeconds: clampQueueDelaySeconds(options.delaySeconds ?? 1),
  });
  return true;
}

type CoalescedWebhookGroup = {
  primary: WebhookEvent;
  superseded: WebhookEvent[];
};

function isCustomerUpdateTopic(topic: string): boolean {
  const t = topic.toLowerCase().trim();
  return t === "customers/update" || t === "customers_update";
}

/**
 * Group claimed events so multiple `customers/update` deliveries for the same
 * `(shopDomain, resourceGid)` execute live Shopify sync + Flow selection once.
 * Order across distinct resources is preserved.
 */
export function coalesceClaimedWebhookEvents(
  events: WebhookEvent[],
): CoalescedWebhookGroup[] {
  const groups: CoalescedWebhookGroup[] = [];
  const customerIndex = new Map<string, number>();

  for (const event of events) {
    if (isCustomerUpdateTopic(event.topic) && event.resourceGid) {
      const key = `${event.shopDomain.toLowerCase()}::${event.resourceGid}`;
      const existingIdx = customerIndex.get(key);
      if (existingIdx !== undefined) {
        const group = groups[existingIdx]!;
        group.superseded.push(group.primary);
        group.primary = event;
        continue;
      }
      customerIndex.set(key, groups.length);
    }
    groups.push({ primary: event, superseded: [] });
  }

  return groups;
}

export type DrainWebhookBatchResult = {
  claimed: number;
  groups: number;
  succeeded: number;
  failed: number;
  coalesced: number;
  releasedBudget: number;
  staleRecovered: number;
  staleExhausted: number;
  remainingDue: number;
  continued: boolean;
  scheduledRetryDelaySec: number | null;
};

/**
 * Drain one bounded batch of due `WebhookEvent` rows with controlled concurrency.
 */
export async function drainWebhookEventsOnce(options?: {
  queue?: Queue;
  leaseOwner?: string;
  batchSize?: number;
  concurrency?: number;
  budgetMs?: number;
  maxAgeMs?: number | null;
  shopDomain?: string;
  now?: Date;
}): Promise<DrainWebhookBatchResult> {
  const startedMs = Date.now();
  const leaseOwner =
    options?.leaseOwner ?? `cf-webhook-${crypto.randomUUID().slice(0, 8)}`;
  const batchSize = Math.max(
    1,
    Math.min(options?.batchSize ?? WEBHOOK_DRAIN_BATCH_SIZE, 50),
  );
  const concurrency = Math.max(
    1,
    Math.min(options?.concurrency ?? WEBHOOK_CONSUMER_CONCURRENCY, 5),
  );
  const budgetMs = Math.max(1_000, options?.budgetMs ?? WEBHOOK_BATCH_BUDGET_MS);
  const maxAgeMs =
    options?.maxAgeMs === undefined
      ? WEBHOOK_MAX_AUTO_RETRY_AGE_MS
      : options.maxAgeMs;

  const stale = await recoverStaleWebhookLeases({
    now: options?.now,
    maxAgeMs,
  });

  const claimed = await claimDueWebhookEvents({
    limit: batchSize,
    leaseOwner,
    now: options?.now,
    maxAgeMs,
    shopDomain: options?.shopDomain,
  });

  const groups = coalesceClaimedWebhookEvents(claimed);
  let succeeded = 0;
  let failed = 0;
  let coalesced = 0;
  let releasedBudget = 0;

  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(groups.length, 1)) },
    async () => {
      while (cursor < groups.length) {
        const idx = cursor++;
        const group = groups[idx];
        if (!group) break;

        if (Date.now() - startedMs >= budgetMs) {
          await releaseWebhookLeaseToPending(group.primary.id, leaseOwner);
          for (const sup of group.superseded) {
            await releaseWebhookLeaseToPending(sup.id, leaseOwner);
          }
          releasedBudget += 1 + group.superseded.length;
          continue;
        }

        const outcome = await processClaimedWebhookEvent(group.primary);
        if (outcome.status === "succeeded" || outcome.status === "skipped") {
          succeeded += 1;
          for (const sup of group.superseded) {
            await markWebhookSucceeded(sup.id, "coalesced_same_customer");
            coalesced += 1;
          }
        } else {
          failed += 1;
          // Supersede older duplicates so one failure retries once, not N times.
          for (const sup of group.superseded) {
            await markWebhookSkipped(sup.id, "coalesced_superseded_by_retry");
            coalesced += 1;
          }
        }
      }
    },
  );

  if (groups.length > 0) {
    await Promise.all(workers);
  }

  const remainingDue = await countDueWebhookEvents({ maxAgeMs });
  let continued = false;
  let scheduledRetryDelaySec: number | null = null;

  if (options?.queue) {
    if (remainingDue > 0) {
      continued = await enqueueWebhookDrainTick(options.queue, {
        delaySeconds: 1,
        reason: "backlog_continue",
      });
    } else {
      const nextWakeupAt = await findNextWebhookWakeupAt({ maxAgeMs });
      if (nextWakeupAt) {
        const waitMs = Math.max(5_000, nextWakeupAt.getTime() - Date.now());
        const delaySec = Math.min(Math.ceil(waitMs / 1000) + 1, 300);
        const locked = await tryDurableLock({
          lockId: "webhook-retry-wakeup",
          owner: leaseOwner,
          ttlMs: Math.max(4_000, (delaySec - 1) * 1000),
        }).catch(() => false);
        if (locked) {
          const sent = await enqueueWebhookDrainTick(options.queue, {
            delaySeconds: delaySec,
            reason: "scheduled_retry",
          });
          if (sent) scheduledRetryDelaySec = delaySec;
        }
      }
    }
  }

  logger.info("webhook_queue_drain_complete", {
    claimed: claimed.length,
    groups: groups.length,
    succeeded,
    failed,
    coalesced,
    releasedBudget,
    staleRecovered: stale.recovered,
    staleExhausted: stale.exhausted,
    remainingDue,
    continued,
    scheduledRetryDelaySec,
  });

  return {
    claimed: claimed.length,
    groups: groups.length,
    succeeded,
    failed,
    coalesced,
    releasedBudget,
    staleRecovered: stale.recovered,
    staleExhausted: stale.exhausted,
    remainingDue,
    continued,
    scheduledRetryDelaySec,
  };
}

/**
 * Cloudflare Queues consumer for `xloxi-smart-mailer-webhooks`.
 */
export async function handleWebhookQueueBatch(
  batch: MessageBatch<WebhookQueueMessage>,
  env: CloudflareWorkerEnv,
): Promise<void> {
  try {
    await drainWebhookEventsOnce({
      queue: env.WEBHOOK_QUEUE,
      leaseOwner: `cf-wq-${crypto.randomUUID().slice(0, 8)}`,
    });
    for (const msg of batch.messages) {
      msg.ack();
    }
  } catch (error) {
    logger.error("webhook_queue_batch_failed", {
      size: batch.messages.length,
      name: error instanceof Error ? error.name : "unknown",
      message: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    });

    for (const msg of batch.messages) {
      const attempts = msg.attempts ?? 1;
      const backoffSec = Math.min(300, 15 * 2 ** Math.min(attempts - 1, 4));
      msg.retry({ delaySeconds: backoffSec });
    }
  }
}

/**
 * Dead-letter consumer for `xloxi-smart-mailer-webhooks-dlq` and `xloxi-smart-mailer-scheduler-dlq`.
 * Never drops silently: logs structured error + writes PII-free `AuditLog` + acks.
 */
export async function handleDeadLetterQueueBatch(
  batch: MessageBatch<unknown>,
): Promise<void> {
  for (const msg of batch.messages) {
    const body =
      msg.body && typeof msg.body === "object"
        ? (msg.body as Record<string, unknown>)
        : {};
    const eventId = typeof body.eventId === "string" ? body.eventId : null;
    const shopDomain =
      typeof body.shopDomain === "string" ? body.shopDomain : null;

    logger.error("cloudflare_dlq_message_received", {
      queue: batch.queue,
      messageId: msg.id,
      attempts: msg.attempts,
      eventId,
      shopDomain,
    });

    await recordWebhookDeadLetter({
      eventId,
      shopDomain,
      reason: `dlq:${batch.queue}:attempts_${msg.attempts}`,
    });

    msg.ack();
  }
}
