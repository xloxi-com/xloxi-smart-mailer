/**
 * Recover EmailJobs stuck in Flow READY when Workflow B never wrote
 * processed_batch_id / never removed xloxi-ready.
 *
 * Root cause: Workflow B triggers on newly added `xloxi-ready`. If that Flow
 * run misses Messaging/ack (rate limit, action failure, etc.) and the ready
 * tag remains, the app's READY reuse path only ensures the tag is present —
 * it does not remove+re-add — so Flow never re-fires.
 *
 * Safety:
 * - Never creates a new product selection / idempotency key.
 * - Reconciles first when Shopify already has processed_batch_id == pending.
 * - Only pulses ready after age + cooldown + retry budget.
 * - Does not treat acknowledgement as delivery proof (same as normal ack).
 */
import {
  EmailJobStatus,
  FlowBatchStatus,
  MarketingConsentState,
} from "../lib/prisma.server";
import prisma from "../db.server";
import { logger } from "../lib/logging.server";
import type { AdminGraphqlClient } from "../shopify/admin-graphql.server";
import {
  deleteCustomerXloxiMetafields,
  fetchCustomerFlowSnapshot,
  setCustomerXloxiMetafields,
  tagsAdd,
  tagsRemove,
} from "./customer-tags-metafields.server";
import {
  acknowledgeFlowBatch,
  type FlowSelectionResult,
} from "./flow-selection.server";
import {
  XLOXI_METAFIELD_KEYS,
  XLOXI_TAG_READY,
  hasReadyTag,
  pickTagForHandle,
} from "./flow-tags.server";

export const STUCK_READY_MIN_AGE_MS = 20 * 60 * 1000;
export const STUCK_READY_RETRY_COOLDOWN_MS = 15 * 60 * 1000;
export const STUCK_READY_MAX_RETRIES = 3;
export const STUCK_READY_SETTLE_MS = 5_000;
export const STUCK_READY_ERROR_CODE = "stuck_ready_retry";

export type StuckReadyDecision =
  | { action: "skip"; reason: string }
  | { action: "reconcile" }
  | { action: "pulse" };

export function decideStuckReadyAction(input: {
  now: Date;
  flowReadyAt: Date | null;
  attemptCount: number;
  lastErrorCode: string | null;
  updatedAt: Date;
  shopifyPending: string | null;
  shopifyProcessed: string | null;
  batchId: string;
  marketingState: string | null;
  mirrorConsent: MarketingConsentState;
  isSuppressed: boolean;
  paused: boolean;
  eligible: boolean;
  minAgeMs?: number;
  cooldownMs?: number;
  maxRetries?: number;
}): StuckReadyDecision {
  const minAgeMs = input.minAgeMs ?? STUCK_READY_MIN_AGE_MS;
  const cooldownMs = input.cooldownMs ?? STUCK_READY_RETRY_COOLDOWN_MS;
  const maxRetries = input.maxRetries ?? STUCK_READY_MAX_RETRIES;

  const marketing = (input.marketingState ?? "").toUpperCase();
  if (marketing !== "SUBSCRIBED") {
    return { action: "skip", reason: "consent_not_subscribed" };
  }
  if (input.mirrorConsent !== MarketingConsentState.SUBSCRIBED) {
    return { action: "skip", reason: "mirror_consent_not_subscribed" };
  }
  if (input.isSuppressed || input.paused || !input.eligible) {
    return { action: "skip", reason: "subscriber_ineligible" };
  }
  if (input.shopifyPending !== input.batchId) {
    return { action: "skip", reason: "pending_mismatch" };
  }

  if (
    input.shopifyProcessed &&
    input.shopifyProcessed === input.shopifyPending
  ) {
    return { action: "reconcile" };
  }

  const readyAt = input.flowReadyAt ?? input.updatedAt;
  if (input.now.getTime() - readyAt.getTime() < minAgeMs) {
    return { action: "skip", reason: "not_old_enough" };
  }

  const priorRetries =
    input.lastErrorCode === STUCK_READY_ERROR_CODE ? input.attemptCount : 0;
  if (priorRetries >= maxRetries) {
    return { action: "skip", reason: "retries_exhausted" };
  }

  if (
    input.lastErrorCode === STUCK_READY_ERROR_CODE &&
    input.now.getTime() - input.updatedAt.getTime() < cooldownMs
  ) {
    return { action: "skip", reason: "cooldown" };
  }

  return { action: "pulse" };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export type StuckReadyRecoveryResult = {
  batchId: string;
  subscriberId: string;
  outcome: "acknowledged" | "pulsed" | "skipped" | "failed";
  reason?: string;
  attemptCount?: number;
};

/**
 * Pulse xloxi-ready for one stuck READY batch without minting a new selection.
 */
export async function recoverOneStuckReadyBatch(options: {
  client: AdminGraphqlClient;
  shopDomain: string;
  shopId: string;
  batchId: string;
  intervalDays: number;
  now?: Date;
  settleMs?: number;
  minAgeMs?: number;
  /** Bypass age/cooldown for merchant-approved manual recovery of a named batch. */
  force?: boolean;
}): Promise<StuckReadyRecoveryResult> {
  const now = options.now ?? new Date();
  const settleMs = options.settleMs ?? STUCK_READY_SETTLE_MS;

  const job = await prisma.emailJob.findFirst({
    where: {
      id: options.batchId,
      shopId: options.shopId,
      flowStatus: FlowBatchStatus.READY,
    },
    include: {
      products: { orderBy: { position: "asc" } },
      subscriber: true,
    },
  });

  if (!job) {
    return {
      batchId: options.batchId,
      subscriberId: "",
      outcome: "skipped",
      reason: "batch_not_ready",
    };
  }

  const snap = await fetchCustomerFlowSnapshot(
    options.client,
    options.shopDomain,
    job.subscriber.shopifyCustomerGid,
  );
  if (!snap) {
    return {
      batchId: job.id,
      subscriberId: job.subscriberId,
      outcome: "skipped",
      reason: "customer_not_found",
    };
  }

  const decision = options.force
    ? snap.metafields.pendingBatchId === job.id &&
      snap.metafields.processedBatchId === snap.metafields.pendingBatchId
      ? ({ action: "reconcile" } as const)
      : ({ action: "pulse" } as const)
    : decideStuckReadyAction({
        now,
        flowReadyAt: job.flowReadyAt,
        attemptCount: job.attemptCount,
        lastErrorCode: job.lastErrorCode,
        updatedAt: job.updatedAt,
        shopifyPending: snap.metafields.pendingBatchId,
        shopifyProcessed: snap.metafields.processedBatchId,
        batchId: job.id,
        marketingState: snap.marketingState,
        mirrorConsent: job.subscriber.marketingConsentState,
        isSuppressed: job.subscriber.isSuppressed,
        paused: job.subscriber.paused,
        eligible: job.subscriber.eligible,
        minAgeMs: options.minAgeMs,
      });

  if (decision.action === "skip") {
    return {
      batchId: job.id,
      subscriberId: job.subscriberId,
      outcome: "skipped",
      reason: decision.reason,
      attemptCount: job.attemptCount,
    };
  }

  if (decision.action === "reconcile") {
    const ack = await acknowledgeFlowBatch({
      shopId: options.shopId,
      subscriberId: job.subscriberId,
      batchId: job.id,
      intervalDays: options.intervalDays,
      client: options.client,
      shopDomain: options.shopDomain,
      customerGid: job.subscriber.shopifyCustomerGid,
      selectionTags: snap.tags,
    });
    return {
      batchId: job.id,
      subscriberId: job.subscriberId,
      outcome: ack.status === "acknowledged" ? "acknowledged" : "failed",
      reason: ack.status === "acknowledged" ? "shopify_already_acked" : ack.status,
    };
  }

  try {
    const handles = job.products
      .map((p) => p.handle)
      .filter((h): h is string => Boolean(h && h.trim()));
    const pickTags = handles.map(pickTagForHandle);
    const missingPicks = pickTags.filter((t) => !snap.tags.includes(t));
    if (missingPicks.length > 0) {
      await tagsAdd(
        options.client,
        options.shopDomain,
        job.subscriber.shopifyCustomerGid,
        missingPicks,
      );
    }

    await setCustomerXloxiMetafields(
      options.client,
      options.shopDomain,
      job.subscriber.shopifyCustomerGid,
      [
        {
          key: XLOXI_METAFIELD_KEYS.pendingBatchId,
          type: "single_line_text_field",
          value: job.id,
        },
        ...(job.selectedSubjectFlowKey
          ? [
              {
                key: XLOXI_METAFIELD_KEYS.subjectId,
                type: "single_line_text_field" as const,
                value: job.selectedSubjectFlowKey,
              },
            ]
          : []),
      ],
    );

    // Flow B triggers on *newly added* xloxi-ready. Remove+re-add in one
    // breath can coalesce into a no-op. Verify the tag is absent before add.
    if (hasReadyTag(snap.tags)) {
      await tagsRemove(
        options.client,
        options.shopDomain,
        job.subscriber.shopifyCustomerGid,
        [XLOXI_TAG_READY],
      );
    }

    let cleared = false;
    for (let i = 0; i < 6; i++) {
      await sleep(Math.max(1_000, Math.floor(settleMs / 2)));
      const mid = await fetchCustomerFlowSnapshot(
        options.client,
        options.shopDomain,
        job.subscriber.shopifyCustomerGid,
      );
      if (!mid || !hasReadyTag(mid.tags)) {
        cleared = true;
        break;
      }
      await tagsRemove(
        options.client,
        options.shopDomain,
        job.subscriber.shopifyCustomerGid,
        [XLOXI_TAG_READY],
      );
    }

    if (!cleared) {
      return {
        batchId: job.id,
        subscriberId: job.subscriberId,
        outcome: "failed",
        reason: "ready_tag_remove_unconfirmed",
      };
    }

    // Brief gap so Shopify emits a distinct "tags added" event for Flow B.
    await sleep(Math.max(2_000, settleMs));

    await tagsAdd(
      options.client,
      options.shopDomain,
      job.subscriber.shopifyCustomerGid,
      [XLOXI_TAG_READY],
    );

    const afterAdd = await fetchCustomerFlowSnapshot(
      options.client,
      options.shopDomain,
      job.subscriber.shopifyCustomerGid,
    );
    if (!afterAdd || !hasReadyTag(afterAdd.tags)) {
      return {
        batchId: job.id,
        subscriberId: job.subscriberId,
        outcome: "failed",
        reason: "ready_tag_add_unconfirmed",
      };
    }

    const nextAttempt = job.attemptCount + 1;
    await prisma.emailJob.update({
      where: { id: job.id },
      data: {
        attemptCount: nextAttempt,
        flowReadyAt: now,
        lastErrorCode: STUCK_READY_ERROR_CODE,
        lastErrorMessage: `pulsed_ready_retry_${nextAttempt}`,
      },
    });

    logger.info("stuck_ready_pulsed", {
      shop: options.shopDomain,
      batchId: job.id,
      attemptCount: nextAttempt,
    });

    return {
      batchId: job.id,
      subscriberId: job.subscriberId,
      outcome: "pulsed",
      reason: "ready_tag_pulsed",
      attemptCount: nextAttempt,
    };
  } catch (error) {
    const reason =
      error instanceof Error ? error.message.slice(0, 180) : "pulse_failed";
    logger.error("stuck_ready_pulse_failed", {
      shop: options.shopDomain,
      batchId: job.id,
      reason,
    });
    return {
      batchId: job.id,
      subscriberId: job.subscriberId,
      outcome: "failed",
      reason,
    };
  }
}

/**
 * Scan shop for stuck READY batches and recover up to `limit` safely.
 */
export async function recoverStuckReadyBatches(options: {
  client: AdminGraphqlClient;
  shopDomain: string;
  shopId: string;
  intervalDays: number;
  now?: Date;
  limit?: number;
  minAgeMs?: number;
}): Promise<{
  scanned: number;
  results: StuckReadyRecoveryResult[];
}> {
  const now = options.now ?? new Date();
  const minAgeMs = options.minAgeMs ?? STUCK_READY_MIN_AGE_MS;
  const cutoff = new Date(now.getTime() - minAgeMs);
  const limit = Math.max(1, Math.min(options.limit ?? 10, 25));

  const jobs = await prisma.emailJob.findMany({
    where: {
      shopId: options.shopId,
      flowStatus: FlowBatchStatus.READY,
      OR: [{ flowReadyAt: { lte: cutoff } }, { flowReadyAt: null, updatedAt: { lte: cutoff } }],
    },
    orderBy: { flowReadyAt: "asc" },
    take: limit,
    select: { id: true },
  });

  const results: StuckReadyRecoveryResult[] = [];
  for (const row of jobs) {
    const result = await recoverOneStuckReadyBatch({
      client: options.client,
      shopDomain: options.shopDomain,
      shopId: options.shopId,
      batchId: row.id,
      intervalDays: options.intervalDays,
      now,
      minAgeMs,
    });
    results.push(result);

    // After the retry budget is spent, release the gate so Mon/Thu can
    // select again later. Does not claim Messaging sent.
    if (result.reason === "retries_exhausted") {
      const job = await prisma.emailJob.findUnique({
        where: { id: row.id },
        include: { subscriber: true },
      });
      if (job?.flowStatus === FlowBatchStatus.READY && job.subscriber) {
        const nextEmailAt =
          job.subscriber.nextEmailAt && job.subscriber.nextEmailAt > now
            ? job.subscriber.nextEmailAt
            : new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
        const abandoned = await abandonStuckReadyBatch({
          client: options.client,
          shopDomain: options.shopDomain,
          shopId: options.shopId,
          batchId: row.id,
          nextEmailAt,
          reason: "retries_exhausted_auto_abandon",
        });
        results[results.length - 1] = abandoned;
      }
    }
  }

  logger.info("stuck_ready_recovery_pass", {
    shop: options.shopDomain,
    scanned: jobs.length,
    pulsed: results.filter((r) => r.outcome === "pulsed").length,
    acknowledged: results.filter((r) => r.outcome === "acknowledged").length,
    skipped: results.filter((r) => r.outcome === "skipped").length,
    failed: results.filter((r) => r.outcome === "failed").length,
  });

  return { scanned: jobs.length, results };
}

/**
 * Release a READY batch that Flow B will not acknowledge — without claiming a
 * Messaging send and without minting a new selection.
 *
 * - Marks EmailJob FAILED / CANCELLED-equivalent flowStatus FAILED
 * - Clears pendingBatchId locally + on Shopify
 * - Removes xloxi-ready only (keeps pick tags until next prepare)
 * - Does **not** write subject history or processed_batch_id
 * - Product history already committed at READY remains (no reselection)
 */
export async function abandonStuckReadyBatch(options: {
  client: AdminGraphqlClient;
  shopDomain: string;
  shopId: string;
  batchId: string;
  nextEmailAt: Date;
  reason: string;
}): Promise<StuckReadyRecoveryResult> {
  const job = await prisma.emailJob.findFirst({
    where: {
      id: options.batchId,
      shopId: options.shopId,
      flowStatus: FlowBatchStatus.READY,
    },
    include: { subscriber: true },
  });
  if (!job) {
    return {
      batchId: options.batchId,
      subscriberId: "",
      outcome: "skipped",
      reason: "batch_not_ready",
    };
  }

  const snap = await fetchCustomerFlowSnapshot(
    options.client,
    options.shopDomain,
    job.subscriber.shopifyCustomerGid,
  );

  await prisma.$transaction(async (tx) => {
    await tx.emailJob.update({
      where: { id: job.id },
      data: {
        flowStatus: FlowBatchStatus.FAILED,
        status: EmailJobStatus.FAILED,
        completedAt: new Date(),
        lastErrorCode: "stuck_ready_abandoned",
        lastErrorMessage: options.reason.slice(0, 500),
      },
    });
    await tx.subscriber.update({
      where: { id: job.subscriberId },
      data: {
        pendingBatchId: null,
        nextEmailAt: options.nextEmailAt,
      },
    });
  });

  try {
    await deleteCustomerXloxiMetafields(
      options.client,
      options.shopDomain,
      job.subscriber.shopifyCustomerGid,
      [XLOXI_METAFIELD_KEYS.pendingBatchId],
    );
  } catch (error) {
    logger.warn("stuck_ready_pending_metafield_delete_failed", {
      shop: options.shopDomain,
      batchId: job.id,
      name: error instanceof Error ? error.name : "unknown",
    });
  }

  await setCustomerXloxiMetafields(
    options.client,
    options.shopDomain,
    job.subscriber.shopifyCustomerGid,
    [
      {
        key: XLOXI_METAFIELD_KEYS.nextSelectionAt,
        type: "date_time",
        value: options.nextEmailAt.toISOString(),
      },
    ],
  );

  if (snap && hasReadyTag(snap.tags)) {
    await tagsRemove(
      options.client,
      options.shopDomain,
      job.subscriber.shopifyCustomerGid,
      [XLOXI_TAG_READY],
    );
  }

  logger.warn("stuck_ready_abandoned", {
    shop: options.shopDomain,
    batchId: job.id,
    reason: options.reason,
    nextEmailAt: options.nextEmailAt.toISOString(),
  });

  return {
    batchId: job.id,
    subscriberId: job.subscriberId,
    outcome: "skipped",
    reason: `abandoned:${options.reason}`,
  };
}

/** Narrow helper for tests / scripts that only need ack polling. */
export async function pollStuckBatchAcknowledgement(options: {
  client: AdminGraphqlClient;
  shopDomain: string;
  shopId: string;
  batchId: string;
  customerGid: string;
  subscriberId: string;
  intervalDays: number;
}): Promise<FlowSelectionResult | { status: "pending" }> {
  const snap = await fetchCustomerFlowSnapshot(
    options.client,
    options.shopDomain,
    options.customerGid,
  );
  const job = await prisma.emailJob.findFirst({
    where: { id: options.batchId, shopId: options.shopId },
    select: { flowStatus: true },
  });

  const acked =
    job?.flowStatus === FlowBatchStatus.ACKNOWLEDGED ||
    (snap?.metafields.pendingBatchId === options.batchId &&
      snap.metafields.processedBatchId === options.batchId);

  if (!acked) return { status: "pending" };

  return acknowledgeFlowBatch({
    shopId: options.shopId,
    subscriberId: options.subscriberId,
    batchId: options.batchId,
    intervalDays: options.intervalDays,
    client: options.client,
    shopDomain: options.shopDomain,
    customerGid: options.customerGid,
    selectionTags: snap?.tags,
  });
}
