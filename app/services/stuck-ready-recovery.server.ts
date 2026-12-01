/**
 * Recover EmailJobs stuck in Flow READY when Workflow B never wrote
 * processed_batch_id / never removed xloxi-ready.
 *
 * Safety (delivery-uncertain):
 * - Missing processed_batch_id does **not** prove Messaging never sent.
 * - Automatic recovery **never** pulses xloxi-ready (would risk duplicate email).
 * - Auto path: reconcile when Shopify already acked, else safely abandon aged READY.
 * - Unsafe ready-pulse is merchant-gated only (`allowUnsafePulse`).
 * - Never creates a new product selection / idempotency key.
 * - Abandon does not write processed_batch_id or subject history.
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
import { calculateNextEmailAt } from "./consent.server";

export const STUCK_READY_MIN_AGE_MS = 20 * 60 * 1000;
export const STUCK_READY_SETTLE_MS = 5_000;
/** @deprecated Pulses are no longer part of automatic recovery. */
export const STUCK_READY_RETRY_COOLDOWN_MS = 15 * 60 * 1000;
/** @deprecated Pulses are no longer part of automatic recovery. */
export const STUCK_READY_MAX_RETRIES = 0;
export const STUCK_READY_ERROR_CODE = "stuck_ready_retry";

export type StuckReadyDecision =
  | { action: "skip"; reason: string }
  | { action: "reconcile" }
  | { action: "abandon"; reason: string };

/**
 * Automatic decision: reconcile known Shopify acks, or abandon aged uncertain
 * READY batches. Never returns a pulse action.
 */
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
  /** Ignored — retained for test/API compatibility. */
  cooldownMs?: number;
  /** Ignored — retained for test/API compatibility. */
  maxRetries?: number;
}): StuckReadyDecision {
  const minAgeMs = input.minAgeMs ?? STUCK_READY_MIN_AGE_MS;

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

  // Delivery uncertain: do not re-fire Workflow B. Release the gate safely.
  return {
    action: "abandon",
    reason: "delivery_uncertain_no_auto_pulse",
  };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export type StuckReadyRecoveryResult = {
  batchId: string;
  subscriberId: string;
  outcome: "acknowledged" | "pulsed" | "skipped" | "failed" | "abandoned";
  reason?: string;
  attemptCount?: number;
};

/**
 * Recover one stuck READY batch.
 *
 * Default: reconcile or abandon only.
 * `allowUnsafePulse`: merchant-approved ready pulse (duplicate-email risk).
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
  /**
   * @deprecated Use allowUnsafePulse. Previously forced a pulse; now only
   * bypasses age for abandon/reconcile unless allowUnsafePulse is also set.
   */
  force?: boolean;
  /**
   * Merchant-approved only. Re-adds xloxi-ready and may duplicate Messaging
   * if the prior Flow run already sent.
   */
  allowUnsafePulse?: boolean;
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

  const alreadyAckedOnShopify =
    snap.metafields.pendingBatchId === job.id &&
    snap.metafields.processedBatchId === snap.metafields.pendingBatchId;

  let decision: StuckReadyDecision;
  if (alreadyAckedOnShopify) {
    decision = { action: "reconcile" };
  } else if (options.allowUnsafePulse) {
    // Explicit merchant opt-in only — never from scheduler.
    decision = {
      action: "abandon",
      reason: "unsafe_pulse_requested",
    };
    // Handled below via dedicated pulse path.
  } else if (options.force) {
    // Force without unsafe pulse: abandon even if not yet aged.
    decision = {
      action: "abandon",
      reason: "delivery_uncertain_forced_abandon",
    };
  } else {
    decision = decideStuckReadyAction({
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
  }

  if (options.allowUnsafePulse && !alreadyAckedOnShopify) {
    return pulseStuckReadyUnsafe({
      client: options.client,
      shopDomain: options.shopDomain,
      job,
      snap,
      now,
      settleMs,
    });
  }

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
      reason:
        ack.status === "acknowledged" ? "shopify_already_acked" : ack.status,
    };
  }

  // Keep abandoned batches on the normal Mon/Thu cadence — never skip the
  // upcoming campaign by stamping an extra future slot.
  const nextEmailAt = calculateNextEmailAt({
    shopId: options.shopId,
    shopifyCustomerGid: job.subscriber.shopifyCustomerGid,
    intervalDays: options.intervalDays,
    lastSuccessfulEmailAt: job.subscriber.lastSuccessfulEmailAt,
    now,
    staggerInitial: false,
  });

  return abandonStuckReadyBatch({
    client: options.client,
    shopDomain: options.shopDomain,
    shopId: options.shopId,
    batchId: job.id,
    nextEmailAt,
    reason: decision.reason,
  });
}

async function pulseStuckReadyUnsafe(options: {
  client: AdminGraphqlClient;
  shopDomain: string;
  job: {
    id: string;
    subscriberId: string;
    attemptCount: number;
    selectedSubjectFlowKey: string | null;
    products: Array<{ handle: string | null }>;
    subscriber: { shopifyCustomerGid: string };
  };
  snap: {
    tags: string[];
  };
  now: Date;
  settleMs: number;
}): Promise<StuckReadyRecoveryResult> {
  const { client, shopDomain, job, snap, now, settleMs } = options;

  logger.warn("stuck_ready_unsafe_pulse_start", {
    shop: shopDomain,
    batchId: job.id,
  });

  try {
    const handles = job.products
      .map((p) => p.handle)
      .filter((h): h is string => Boolean(h && h.trim()));
    const pickTags = handles.map(pickTagForHandle);
    const missingPicks = pickTags.filter((t) => !snap.tags.includes(t));
    if (missingPicks.length > 0) {
      await tagsAdd(client, shopDomain, job.subscriber.shopifyCustomerGid, missingPicks);
    }

    await setCustomerXloxiMetafields(
      client,
      shopDomain,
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

    if (hasReadyTag(snap.tags)) {
      await tagsRemove(
        client,
        shopDomain,
        job.subscriber.shopifyCustomerGid,
        [XLOXI_TAG_READY],
      );
    }

    let cleared = false;
    for (let i = 0; i < 6; i++) {
      await sleep(Math.max(1_000, Math.floor(settleMs / 2)));
      const mid = await fetchCustomerFlowSnapshot(
        client,
        shopDomain,
        job.subscriber.shopifyCustomerGid,
      );
      if (!mid || !hasReadyTag(mid.tags)) {
        cleared = true;
        break;
      }
      await tagsRemove(
        client,
        shopDomain,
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

    await sleep(Math.max(2_000, settleMs));
    await tagsAdd(
      client,
      shopDomain,
      job.subscriber.shopifyCustomerGid,
      [XLOXI_TAG_READY],
    );

    const afterAdd = await fetchCustomerFlowSnapshot(
      client,
      shopDomain,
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
        lastErrorMessage: `unsafe_pulsed_ready_${nextAttempt}`,
      },
    });

    return {
      batchId: job.id,
      subscriberId: job.subscriberId,
      outcome: "pulsed",
      reason: "unsafe_ready_tag_pulsed",
      attemptCount: nextAttempt,
    };
  } catch (error) {
    const reason =
      error instanceof Error ? error.message.slice(0, 180) : "pulse_failed";
    logger.error("stuck_ready_pulse_failed", {
      shop: shopDomain,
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
 * Scan shop for stuck READY batches — reconcile or abandon only (no pulse).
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
      OR: [
        { flowReadyAt: { lte: cutoff } },
        { flowReadyAt: null, updatedAt: { lte: cutoff } },
      ],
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
  }

  logger.info("stuck_ready_recovery_pass", {
    shop: options.shopDomain,
    scanned: jobs.length,
    pulsed: results.filter((r) => r.outcome === "pulsed").length,
    acknowledged: results.filter((r) => r.outcome === "acknowledged").length,
    abandoned: results.filter((r) => r.outcome === "abandoned").length,
    skipped: results.filter((r) => r.outcome === "skipped").length,
    failed: results.filter((r) => r.outcome === "failed").length,
  });

  return { scanned: jobs.length, results };
}

/**
 * Release a READY batch without claiming Messaging sent and without a new selection.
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
    outcome: "abandoned",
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
