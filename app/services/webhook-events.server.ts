/**
 * Durable webhook event ledger: dedupe, atomic SKIP LOCKED claiming,
 * stale PROCESSING lease recovery, bounded exponential backoff, and DLQ audit.
 */
import type { Prisma, WebhookEvent } from "@prisma/client";
import prisma, { withDbSaturationRetry } from "../db.server";
import { Prisma as PrismaRuntime, WebhookEventStatus } from "../lib/prisma.server";
import { logger } from "../lib/logging.server";
import { extractSafeWebhookMeta } from "./webhook-safe-payload.server";

/** Lease duration for a single webhook event claim (GraphQL + DB). */
export const WEBHOOK_LEASE_MS = 90_000;

/**
 * Automatic Cloudflare Queue drain only retries events created within this live
 * campaign window (30 minutes). Older historical misses are preserved for
 * merchant-approved recovery rather than silently sending delayed emails.
 */
export const WEBHOOK_MAX_AUTO_RETRY_AGE_MS = 30 * 60 * 1000;

export function readShopifyWebhookId(request: Request): string {
  return (
    request.headers.get("x-shopify-webhook-id") ||
    request.headers.get("X-Shopify-Webhook-Id") ||
    ""
  );
}

export function readShopifyApiVersion(request: Request): string | null {
  return (
    request.headers.get("x-shopify-api-version") ||
    request.headers.get("X-Shopify-API-Version")
  );
}

export function readShopifyTriggeredAt(request: Request): Date | null {
  const raw =
    request.headers.get("x-shopify-triggered-at") ||
    request.headers.get("X-Shopify-Triggered-At");
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function computeWebhookBackoffMs(attemptCount: number): number {
  const clamped = Math.min(Math.max(attemptCount, 1), 6);
  const jitter = Math.floor(Math.random() * 500);
  return Math.min(120_000, 2 ** clamped * 2_000 + jitter);
}

export type EnqueueWebhookResult =
  | { duplicate: false; event: WebhookEvent }
  | { duplicate: true; event: WebhookEvent | null };

/**
 * Insert a PENDING webhook event. Unique webhookId is the final dedupe safeguard.
 * Wrapped in bounded DB saturation retry so brief pool pressure still returns 200 fast.
 */
export async function enqueueWebhookEvent(options: {
  shopDomain: string;
  shopId?: string | null;
  topic: string;
  webhookId: string;
  apiVersion?: string | null;
  payload: unknown;
  triggeredAt?: Date | null;
}): Promise<EnqueueWebhookResult> {
  if (!options.webhookId) {
    logger.warn("webhook_missing_delivery_id", {
      shop: options.shopDomain,
      topic: options.topic,
    });
  }

  const webhookId =
    options.webhookId ||
    `missing:${options.shopDomain}:${options.topic}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;

  const meta = extractSafeWebhookMeta(options.topic, options.payload);
  const resourceUpdatedAt =
    meta.resourceUpdatedAt ?? options.triggeredAt ?? null;

  try {
    const event = await withDbSaturationRetry(
      () =>
        prisma.webhookEvent.create({
          data: {
            shopDomain: options.shopDomain,
            shopId: options.shopId ?? null,
            topic: options.topic,
            webhookId,
            apiVersion: options.apiVersion ?? null,
            status: WebhookEventStatus.PENDING,
            resourceGid: meta.resourceGid,
            resourceUpdatedAt,
            payloadHash: meta.payloadHash,
            safePayload: meta.safePayload as Prisma.InputJsonValue,
            nextRetryAt: new Date(),
          },
        }),
      { maxAttempts: 3, baseDelayMs: 150, maxDelayMs: 900 },
    );
    return { duplicate: false, event };
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code: string }).code)
        : "";
    if (code !== "P2002") throw error;

    const existing = await withDbSaturationRetry(
      () =>
        prisma.webhookEvent.findFirst({
          where: {
            OR: [
              { webhookId },
              {
                shopDomain: options.shopDomain,
                topic: options.topic,
                webhookId,
              },
            ],
          },
        }),
      { maxAttempts: 2, baseDelayMs: 150, maxDelayMs: 600 },
    );
    logger.info("webhook_duplicate_delivery", {
      shop: options.shopDomain,
      topic: options.topic,
      webhookId,
      existingStatus: existing?.status,
    });
    return { duplicate: true, event: existing };
  }
}

/** @deprecated Prefer enqueueWebhookEvent — kept for older call sites/tests. */
export async function claimWebhookEvent(options: {
  shopDomain: string;
  shopId?: string | null;
  topic: string;
  webhookId: string;
  apiVersion?: string | null;
}): Promise<boolean> {
  const result = await enqueueWebhookEvent({
    ...options,
    payload: {},
  });
  return !result.duplicate;
}

export async function markWebhookProcessing(
  eventId: string,
  leaseOwner: string,
  leaseMs = WEBHOOK_LEASE_MS,
): Promise<WebhookEvent | null> {
  const now = new Date();
  const updated = await withDbSaturationRetry(() =>
    prisma.webhookEvent.updateMany({
      where: {
        id: eventId,
        OR: [
          { status: WebhookEventStatus.PENDING },
          {
            status: WebhookEventStatus.FAILED,
            nextRetryAt: { not: null, lte: now },
          },
          {
            status: WebhookEventStatus.PROCESSING,
            leaseExpiresAt: { lte: now },
          },
        ],
      },
      data: {
        status: WebhookEventStatus.PROCESSING,
        attemptCount: { increment: 1 },
        leaseOwner,
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
        lastError: null,
      },
    }),
  );
  if (updated.count === 0) return null;
  return prisma.webhookEvent.findUnique({ where: { id: eventId } });
}

/**
 * Return an unclaimed/deferred PROCESSING row back to PENDING without burning
 * its retry budget (used when batch wall-clock budget expires before start).
 */
export async function releaseWebhookLeaseToPending(
  eventId: string,
  leaseOwner: string,
): Promise<void> {
  await prisma.webhookEvent.updateMany({
    where: {
      id: eventId,
      status: WebhookEventStatus.PROCESSING,
      leaseOwner,
    },
    data: {
      status: WebhookEventStatus.PENDING,
      attemptCount: { decrement: 1 },
      leaseOwner: null,
      leaseExpiresAt: null,
      nextRetryAt: new Date(),
    },
  });
}

export async function markWebhookSucceeded(
  eventId: string,
  note?: string | null,
): Promise<void> {
  await withDbSaturationRetry(() =>
    prisma.webhookEvent.update({
      where: { id: eventId },
      data: {
        status: WebhookEventStatus.SUCCEEDED,
        processedAt: new Date(),
        leaseOwner: null,
        leaseExpiresAt: null,
        nextRetryAt: null,
        lastError: note ? note.slice(0, 500) : null,
      },
    }),
  );
}

export async function markWebhookSkipped(
  eventId: string,
  reason: string,
): Promise<void> {
  await withDbSaturationRetry(() =>
    prisma.webhookEvent.update({
      where: { id: eventId },
      data: {
        status: WebhookEventStatus.SKIPPED,
        processedAt: new Date(),
        leaseOwner: null,
        leaseExpiresAt: null,
        nextRetryAt: null,
        lastError: reason.slice(0, 500),
      },
    }),
  );
}

export async function recordWebhookDeadLetter(options: {
  eventId?: string | null;
  shopId?: string | null;
  shopDomain?: string | null;
  topic?: string | null;
  webhookId?: string | null;
  reason: string;
}): Promise<void> {
  try {
    if (options.eventId) {
      await prisma.webhookEvent.updateMany({
        where: {
          id: options.eventId,
          status: { not: WebhookEventStatus.SUCCEEDED },
        },
        data: {
          status: WebhookEventStatus.FAILED,
          lastError: `dead_letter:${options.reason}`.slice(0, 1000),
          processingError: `dead_letter:${options.reason}`.slice(0, 1000),
          leaseOwner: null,
          leaseExpiresAt: null,
          nextRetryAt: null,
          processedAt: new Date(),
        },
      });
    }
    await prisma.auditLog.create({
      data: {
        shopId: options.shopId ?? null,
        action: "WEBHOOK",
        entityType: "WebhookDeadLetter",
        entityId: options.eventId ?? options.webhookId ?? null,
        actorType: "system",
        metadata: {
          shopDomain: options.shopDomain ?? null,
          topic: options.topic ?? null,
          webhookId: options.webhookId ?? null,
          reason: options.reason.slice(0, 300),
        } as Prisma.InputJsonValue,
      },
    });
  } catch (error) {
    logger.error("webhook_dead_letter_audit_failed", {
      name: error instanceof Error ? error.name : "unknown",
    });
  }
}

export async function markWebhookFailed(
  eventId: string,
  error: unknown,
): Promise<WebhookEvent> {
  const event = await withDbSaturationRetry(() =>
    prisma.webhookEvent.findUniqueOrThrow({
      where: { id: eventId },
    }),
  );
  const message =
    error instanceof Error ? error.message : String(error ?? "unknown");
  const attempts = event.attemptCount;
  const exhausted = attempts >= event.maxAttempts;
  const backoffMs = computeWebhookBackoffMs(attempts);
  const nextRetryAt = exhausted ? null : new Date(Date.now() + backoffMs);

  logger.error("webhook_processing_failed", {
    shop: event.shopDomain,
    topic: event.topic,
    webhookId: event.webhookId,
    attemptCount: attempts,
    exhausted,
    nextRetryAt: nextRetryAt?.toISOString() ?? null,
    name: error instanceof Error ? error.name : "unknown",
  });

  const updated = await withDbSaturationRetry(() =>
    prisma.webhookEvent.update({
      where: { id: eventId },
      data: {
        status: WebhookEventStatus.FAILED,
        lastError: message.slice(0, 1000),
        processingError: message.slice(0, 1000),
        leaseOwner: null,
        leaseExpiresAt: null,
        nextRetryAt: exhausted ? null : nextRetryAt,
        ...(exhausted ? { processedAt: new Date() } : {}),
      },
    }),
  );

  if (exhausted) {
    await recordWebhookDeadLetter({
      eventId: event.id,
      shopId: event.shopId,
      shopDomain: event.shopDomain,
      topic: event.topic,
      webhookId: event.webhookId,
      reason: message,
    });
  }

  return updated;
}

/**
 * Recover stale PROCESSING webhook leases whose worker isolate died or timed out.
 * Retryable rows become eligible immediately; exhausted rows move to terminal FAILED + DLQ audit.
 */
export async function recoverStaleWebhookLeases(options?: {
  now?: Date;
  maxAgeMs?: number | null;
  limit?: number;
}): Promise<{ recovered: number; exhausted: number }> {
  const now = options?.now ?? new Date();
  const maxAgeMs =
    options?.maxAgeMs === undefined
      ? WEBHOOK_MAX_AUTO_RETRY_AGE_MS
      : options.maxAgeMs;
  const cutoff = maxAgeMs != null ? new Date(now.getTime() - maxAgeMs) : null;
  const limit = Math.max(1, Math.min(options?.limit ?? 100, 250));

  const stale = await withDbSaturationRetry(() =>
    prisma.webhookEvent.findMany({
      where: {
        status: WebhookEventStatus.PROCESSING,
        leaseExpiresAt: { lte: now },
        ...(cutoff ? { createdAt: { gte: cutoff } } : {}),
      },
      orderBy: { createdAt: "asc" },
      take: limit,
    }),
  );

  let recovered = 0;
  let exhausted = 0;

  for (const row of stale) {
    if (row.attemptCount >= row.maxAttempts) {
      const res = await prisma.webhookEvent.updateMany({
        where: {
          id: row.id,
          status: WebhookEventStatus.PROCESSING,
          leaseExpiresAt: { lte: now },
        },
        data: {
          status: WebhookEventStatus.FAILED,
          lastError: "stale_processing_lease_exhausted",
          processingError: "stale_processing_lease_exhausted",
          leaseOwner: null,
          leaseExpiresAt: null,
          nextRetryAt: null,
          processedAt: now,
        },
      });
      if (res.count > 0) {
        exhausted += res.count;
        await recordWebhookDeadLetter({
          eventId: row.id,
          shopId: row.shopId,
          shopDomain: row.shopDomain,
          topic: row.topic,
          webhookId: row.webhookId,
          reason: "stale_processing_lease_exhausted",
        });
      }
    } else {
      const res = await prisma.webhookEvent.updateMany({
        where: {
          id: row.id,
          status: WebhookEventStatus.PROCESSING,
          leaseExpiresAt: { lte: now },
        },
        data: {
          status: WebhookEventStatus.FAILED,
          lastError: "stale_processing_lease_recovered",
          leaseOwner: null,
          leaseExpiresAt: null,
          nextRetryAt: now,
        },
      });
      recovered += res.count;
    }
  }

  if (recovered > 0 || exhausted > 0) {
    logger.warn("webhook_stale_leases_recovered", { recovered, exhausted });
  }

  return { recovered, exhausted };
}

/**
 * Atomically claim due webhook events with `FOR UPDATE SKIP LOCKED`.
 * Safe across concurrent Cloudflare Queue consumer invocations.
 */
export async function claimDueWebhookEvents(options: {
  limit?: number;
  leaseOwner: string;
  leaseMs?: number;
  now?: Date;
  maxAgeMs?: number | null;
  shopDomain?: string;
}): Promise<WebhookEvent[]> {
  const limit = Math.max(1, Math.min(options.limit ?? 15, 50));
  const leaseMs = options.leaseMs ?? WEBHOOK_LEASE_MS;
  const now = options.now ?? new Date();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const maxAgeMs =
    options.maxAgeMs === undefined
      ? WEBHOOK_MAX_AUTO_RETRY_AGE_MS
      : options.maxAgeMs;
  const cutoff = maxAgeMs != null ? new Date(now.getTime() - maxAgeMs) : null;

  const claimedIds = await withDbSaturationRetry(() =>
    prisma.$transaction(async (tx) => {
      const shopFilter = options.shopDomain
        ? PrismaRuntime.sql`AND w."shopDomain" = ${options.shopDomain}`
        : PrismaRuntime.empty;
      const ageFilter = cutoff
        ? PrismaRuntime.sql`AND w."createdAt" >= ${cutoff}`
        : PrismaRuntime.empty;

      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT w.id
        FROM "WebhookEvent" w
        WHERE (
            (w.status = 'PENDING' AND (w."nextRetryAt" IS NULL OR w."nextRetryAt" <= ${now}))
            OR (w.status = 'FAILED' AND w."attemptCount" < w."maxAttempts" AND w."nextRetryAt" IS NOT NULL AND w."nextRetryAt" <= ${now})
            OR (w.status = 'PROCESSING' AND w."leaseExpiresAt" IS NOT NULL AND w."leaseExpiresAt" <= ${now} AND w."attemptCount" < w."maxAttempts")
          )
          ${shopFilter}
          ${ageFilter}
        ORDER BY w."createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${limit}
      `;

      if (rows.length === 0) return [] as string[];
      const ids = rows.map((r) => r.id);
      await tx.webhookEvent.updateMany({
        where: { id: { in: ids } },
        data: {
          status: WebhookEventStatus.PROCESSING,
          attemptCount: { increment: 1 },
          leaseOwner: options.leaseOwner,
          leaseExpiresAt,
          lastError: null,
        },
      });
      return ids;
    }),
  );

  if (claimedIds.length === 0) return [];

  return withDbSaturationRetry(() =>
    prisma.webhookEvent.findMany({
      where: { id: { in: claimedIds } },
      orderBy: { createdAt: "asc" },
    }),
  );
}

export async function countDueWebhookEvents(options?: {
  now?: Date;
  maxAgeMs?: number | null;
  shopDomain?: string;
}): Promise<number> {
  const now = options?.now ?? new Date();
  const maxAgeMs =
    options?.maxAgeMs === undefined
      ? WEBHOOK_MAX_AUTO_RETRY_AGE_MS
      : options.maxAgeMs;
  const cutoff = maxAgeMs != null ? new Date(now.getTime() - maxAgeMs) : null;

  return withDbSaturationRetry(() =>
    prisma.webhookEvent.count({
      where: {
        ...(options?.shopDomain ? { shopDomain: options.shopDomain } : {}),
        ...(cutoff ? { createdAt: { gte: cutoff } } : {}),
        OR: [
          {
            status: WebhookEventStatus.PENDING,
            OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
          },
          {
            status: WebhookEventStatus.FAILED,
            nextRetryAt: { not: null, lte: now },
          },
          {
            status: WebhookEventStatus.PROCESSING,
            leaseExpiresAt: { lte: now },
          },
        ],
      },
    }),
  );
}

/**
 * Find the earliest future retry or lease-expiry timestamp so the Cloudflare
 * Queue consumer can schedule a delayed wake-up message automatically.
 */
export async function findNextWebhookWakeupAt(options?: {
  now?: Date;
  maxAgeMs?: number | null;
}): Promise<Date | null> {
  const now = options?.now ?? new Date();
  const maxAgeMs =
    options?.maxAgeMs === undefined
      ? WEBHOOK_MAX_AUTO_RETRY_AGE_MS
      : options.maxAgeMs;
  const cutoff = maxAgeMs != null ? new Date(now.getTime() - maxAgeMs) : null;

  const [nextFailed, nextLease] = await Promise.all([
    prisma.webhookEvent.findFirst({
      where: {
        status: WebhookEventStatus.FAILED,
        nextRetryAt: { gt: now },
        ...(cutoff ? { createdAt: { gte: cutoff } } : {}),
      },
      orderBy: { nextRetryAt: "asc" },
      select: { nextRetryAt: true },
    }),
    prisma.webhookEvent.findFirst({
      where: {
        status: WebhookEventStatus.PROCESSING,
        leaseExpiresAt: { gt: now },
        ...(cutoff ? { createdAt: { gte: cutoff } } : {}),
      },
      orderBy: { leaseExpiresAt: "asc" },
      select: { leaseExpiresAt: true },
    }),
  ]);

  const candidates = [
    nextFailed?.nextRetryAt ?? null,
    nextLease?.leaseExpiresAt ?? null,
  ].filter((d): d is Date => d != null);

  if (candidates.length === 0) return null;
  return candidates.reduce((a, b) => (a.getTime() <= b.getTime() ? a : b));
}

/**
 * Count active in-flight webhooks for a shop (scheduler backpressure signal).
 */
export async function countActiveWebhookBacklog(
  shopId: string,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - WEBHOOK_MAX_AUTO_RETRY_AGE_MS);
  return withDbSaturationRetry(() =>
    prisma.webhookEvent.count({
      where: {
        shopId,
        createdAt: { gte: cutoff },
        status: {
          in: [WebhookEventStatus.PENDING, WebhookEventStatus.PROCESSING],
        },
      },
    }),
  );
}

/**
 * Claim due webhook jobs for a non-queue worker tick (Node / ops fallback).
 */
export async function listDueWebhookEvents(
  limit = 25,
  options?: { maxAgeMs?: number | null },
): Promise<WebhookEvent[]> {
  const now = new Date();
  const cutoff =
    options?.maxAgeMs != null ? new Date(now.getTime() - options.maxAgeMs) : null;
  return prisma.webhookEvent.findMany({
    where: {
      ...(cutoff ? { createdAt: { gte: cutoff } } : {}),
      OR: [
        {
          status: WebhookEventStatus.PENDING,
          OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
        },
        {
          status: WebhookEventStatus.FAILED,
          nextRetryAt: { not: null, lte: now },
        },
        {
          status: WebhookEventStatus.PROCESSING,
          leaseExpiresAt: { lte: now },
        },
      ],
    },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
}
