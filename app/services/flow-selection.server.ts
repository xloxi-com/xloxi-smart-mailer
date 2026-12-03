/**
 * Flow-triggered random product selection → customer tags + metafields.
 *
 * Lifecycle:
 * 1. Detect xloxi-request on customers/update webhook
 * 2. Verify consent (+ next-due gate only after a completed send)
 * 3. Reserve unique batch (EmailJob) — no duplicate pending batches
 * 4. Commit product history (prevents reselection)
 * 5. Remove previous completed XLOXI selection tags only
 * 6. Add xloxi-pick:handle tags + pending_batch_id metafield
 * 7. Add xloxi-ready last, then remove xloxi-request
 * 8. On processed_batch_id acknowledgement → mark ACKNOWLEDGED (not delivery)
 */
import { EmailJobStatus, FlowBatchStatus, MarketingConsentState } from "../lib/prisma.server";
import prisma from "../db.server";
import { logger } from "../lib/logging.server";
import type { AdminGraphqlClient } from "../shopify/admin-graphql.server";
import { commitProductHistoryAfterAcceptance } from "./product-history.server";
import { reserveEmailBatch } from "./email-reservation.server";
import {
  fetchCustomerFlowSnapshot,
  setCustomerXloxiMetafields,
  syncNextSelectionMetafieldIfStale,
  tagsAdd,
  tagsRemove,
} from "./customer-tags-metafields.server";
import {
  XLOXI_METAFIELD_KEYS,
  XLOXI_TAG_READY,
  XLOXI_TAG_REQUEST,
  hasReadyTag,
  hasRequestTag,
  listCompletedSelectionTags,
  pickTagForHandle,
} from "./flow-tags.server";
import {
  calculateNextEmailAt,
  campaignSlotStartUtc,
  nextScheduledSlot,
  SCHEDULE_HOUR_UTC,
} from "./consent.server";
import {
  commitSubjectHistoryAfterAck,
  selectNextEmailSubject,
} from "./subject-rotation.server";

export type FlowSelectionResult =
  | { status: "skipped"; reason: string }
  | { status: "ready"; batchId: string; productCount: number; reused: boolean }
  | { status: "acknowledged"; batchId: string }
  | { status: "failed"; reason: string };

function isSubscribed(marketingState: string | null | undefined): boolean {
  return (marketingState ?? "").toUpperCase() === "SUBSCRIBED";
}

async function removeRequestTag(
  client: AdminGraphqlClient,
  shopDomain: string,
  customerGid: string,
): Promise<void> {
  try {
    await tagsRemove(client, shopDomain, customerGid, [XLOXI_TAG_REQUEST]);
  } catch {
    /* ignore */
  }
}

/**
 * After Flow acknowledgement, remove only xloxi-ready.
 * Keep xloxi-pick:* until the next batch prepare — Messaging Liquid reads
 * those tags while rendering; stripping them early yields fallback content.
 */
async function removeReadyTagAfterAck(
  client: AdminGraphqlClient,
  shopDomain: string,
  customerGid: string,
  tags: string[],
): Promise<void> {
  if (!hasReadyTag(tags)) return;
  try {
    await tagsRemove(client, shopDomain, customerGid, [XLOXI_TAG_READY]);
    logger.info("flow_ready_tag_removed_after_ack", {
      shop: shopDomain,
      customerGid,
    });
  } catch (error) {
    logger.warn("flow_ready_tag_remove_failed", {
      shop: shopDomain,
      customerGid,
      name: error instanceof Error ? error.name : "unknown",
    });
  }
}

function isTerminalFlowJob(job: {
  flowStatus: string | null;
  status: string;
}): boolean {
  return (
    job.flowStatus === FlowBatchStatus.ACKNOWLEDGED ||
    job.flowStatus === FlowBatchStatus.FAILED ||
    job.flowStatus === FlowBatchStatus.CANCELLED ||
    job.status === EmailJobStatus.ACCEPTED ||
    job.status === EmailJobStatus.FAILED ||
    job.status === EmailJobStatus.CANCELLED
  );
}

/**
 * When Shopify Flow has written processed_batch_id (often equal to pending),
 * finalize the EmailJob even if local processedBatchId was already mirrored.
 * Also repairs jobs stuck READY/PENDING with acknowledgedAt set.
 */
async function reconcileProcessedBatchAcknowledgement(options: {
  client: AdminGraphqlClient;
  shopDomain: string;
  shopId: string;
  customerGid: string;
  subscriberId: string;
  intervalDays: number;
  processedBatchId: string | null;
  pendingBatchIdLocal: string | null;
  processedBatchIdLocal: string | null;
  tags: string[];
}): Promise<FlowSelectionResult | null> {
  const processedId = options.processedBatchId?.trim() || null;
  if (!processedId) return null;

  const job = await prisma.emailJob.findFirst({
    where: {
      id: processedId,
      shopId: options.shopId,
      subscriberId: options.subscriberId,
    },
    select: {
      id: true,
      flowStatus: true,
      status: true,
      acknowledgedAt: true,
    },
  });

  if (!job) {
    if (processedId !== options.processedBatchIdLocal) {
      await prisma.subscriber.update({
        where: { id: options.subscriberId },
        data: {
          processedBatchId: processedId,
          pendingBatchId: null,
          lastProcessedAt: new Date(),
        },
      });
      logger.warn("flow_ack_unknown_batch", {
        shop: options.shopDomain,
        customerGid: options.customerGid,
        processedId,
      });
    }
    await removeReadyTagAfterAck(
      options.client,
      options.shopDomain,
      options.customerGid,
      options.tags,
    );
    return null;
  }

  const needsAck = !isTerminalFlowJob(job);
  const mirrorLag =
    options.processedBatchIdLocal !== processedId ||
    options.pendingBatchIdLocal === processedId;

  if (!needsAck && !mirrorLag && !hasReadyTag(options.tags)) {
    return null;
  }

  if (needsAck || mirrorLag) {
    const ack = await acknowledgeFlowBatch({
      shopId: options.shopId,
      subscriberId: options.subscriberId,
      batchId: processedId,
      intervalDays: options.intervalDays,
      client: options.client,
      shopDomain: options.shopDomain,
      customerGid: options.customerGid,
      selectionTags: options.tags,
    });
    return ack.status === "acknowledged" ? ack : null;
  }

  await removeReadyTagAfterAck(
    options.client,
    options.shopDomain,
    options.customerGid,
    options.tags,
  );
  return null;
}

/**
 * Process a customer update for Flow request / acknowledgement.
 * Guarded against recursion: ignores events that only contain our write-back tags
 * when request is absent and acknowledgement already synced.
 */
export async function processCustomerFlowUpdate(options: {
  client: AdminGraphqlClient;
  shopDomain: string;
  shopId: string;
  customerGid: string;
  intervalDays: number;
  productsPerEmail: number;
  inStockOnly: boolean;
  automationEnabled: boolean;
  testMode: boolean;
  /** Bypass nextEmailAt even after a completed send (safe single-customer test). */
  forceProcess?: boolean;
}): Promise<FlowSelectionResult> {
  const snapshot = await fetchCustomerFlowSnapshot(
    options.client,
    options.shopDomain,
    options.customerGid,
  );
  if (!snapshot) {
    logger.info("flow_selection_skip", {
      shop: options.shopDomain,
      customerGid: options.customerGid,
      reason: "customer_not_found",
    });
    return { status: "skipped", reason: "customer_not_found" };
  }

  const subscriber = await prisma.subscriber.findUnique({
    where: {
      shopId_shopifyCustomerGid: {
        shopId: options.shopId,
        shopifyCustomerGid: options.customerGid,
      },
    },
  });
  if (!subscriber || subscriber.deletedAt) {
    logger.info("flow_selection_skip", {
      shop: options.shopDomain,
      customerGid: options.customerGid,
      reason: "subscriber_not_mirrored",
    });
    return { status: "skipped", reason: "subscriber_not_mirrored" };
  }

  // Sync metafield mirrors locally (acknowledgement path).
  // Must run even when local processedBatchId already matches — jobs can remain
  // READY/PENDING with acknowledgedAt after a prior partial / re-activated batch.
  const reconciled = await reconcileProcessedBatchAcknowledgement({
    client: options.client,
    shopDomain: options.shopDomain,
    shopId: options.shopId,
    customerGid: options.customerGid,
    subscriberId: subscriber.id,
    intervalDays: options.intervalDays,
    processedBatchId: snapshot.metafields.processedBatchId,
    pendingBatchIdLocal: subscriber.pendingBatchId,
    processedBatchIdLocal: subscriber.processedBatchId,
    tags: snapshot.tags,
  });
  if (reconciled && !hasRequestTag(snapshot.tags)) {
    return reconciled;
  }

  if (!hasRequestTag(snapshot.tags)) {
    // Keep Shopify next_selection_at aligned if DB schedule was updated out-of-band.
    const latestSub =
      reconciled != null
        ? await prisma.subscriber.findUnique({
            where: { id: subscriber.id },
            select: { nextEmailAt: true },
          })
        : subscriber;
    if (latestSub) {
      await syncNextSelectionMetafieldIfStale({
        client: options.client,
        shop: options.shopDomain,
        customerGid: options.customerGid,
        subscriberNextEmailAt: latestSub.nextEmailAt,
        shopifyNextSelectionAt: snapshot.metafields.nextSelectionAt,
      }).catch((error) => {
        logger.warn("flow_next_selection_sync_failed", {
          shop: options.shopDomain,
          name: error instanceof Error ? error.name : "unknown",
        });
      });
    }
    return { status: "skipped", reason: "no_request_tag" };
  }

  // Refresh subscriber + Shopify snapshot after possible ack / tag cleanup.
  const current = await prisma.subscriber.findUniqueOrThrow({
    where: { id: subscriber.id },
  });
  const liveSnapshot =
    reconciled != null
      ? ((await fetchCustomerFlowSnapshot(
          options.client,
          options.shopDomain,
          options.customerGid,
        )) ?? snapshot)
      : snapshot;

  const shopifyPending = liveSnapshot.metafields.pendingBatchId;
  const shopifyProcessed = liveSnapshot.metafields.processedBatchId;
  const flowAlreadyAcked =
    Boolean(shopifyProcessed) &&
    Boolean(shopifyPending) &&
    shopifyProcessed === shopifyPending;

  // Recursion guard: in-flight READY only when Flow has NOT acknowledged yet.
  if (
    !flowAlreadyAcked &&
    hasReadyTag(liveSnapshot.tags) &&
    shopifyPending &&
    current.pendingBatchId === shopifyPending
  ) {
    await removeRequestTag(
      options.client,
      options.shopDomain,
      options.customerGid,
    );
    logger.info("flow_selection_reuse_ready", {
      shop: options.shopDomain,
      batchId: shopifyPending,
    });
    return {
      status: "ready",
      batchId: shopifyPending,
      productCount: 0,
      reused: true,
    };
  }

  if (!options.automationEnabled && !options.testMode && !options.forceProcess) {
    logger.info("flow_selection_skip", {
      shop: options.shopDomain,
      reason: "automation_disabled",
    });
    return { status: "skipped", reason: "automation_disabled" };
  }

  if (!isSubscribed(liveSnapshot.marketingState)) {
    await removeRequestTag(
      options.client,
      options.shopDomain,
      options.customerGid,
    );
    return { status: "skipped", reason: "consent_not_subscribed" };
  }

  if (current.marketingConsentState !== MarketingConsentState.SUBSCRIBED) {
    return { status: "skipped", reason: "mirror_consent_not_subscribed" };
  }

  if (current.isSuppressed || current.paused || !current.eligible) {
    await removeRequestTag(
      options.client,
      options.shopDomain,
      options.customerGid,
    );
    return { status: "skipped", reason: "subscriber_ineligible" };
  }

  const now = new Date();
  const notDue = current.nextEmailAt != null && current.nextEmailAt > now;
  const hasCompletedSend = current.lastSuccessfulEmailAt != null;
  /**
   * xloxi-request is the Flow/scheduler due signal.
   * Only enforce nextEmailAt after a completed send (prevents same-week doubles).
   * Never-sent subscribers (staggered nextEmailAt) must still process when tagged.
   * forceProcess (single-customer admin test) may bypass; testMode alone must not
   * create duplicate batches after acknowledgement.
   */
  if (notDue && hasCompletedSend && !options.forceProcess) {
    await syncNextSelectionMetafieldIfStale({
      client: options.client,
      shop: options.shopDomain,
      customerGid: options.customerGid,
      subscriberNextEmailAt: current.nextEmailAt,
      shopifyNextSelectionAt: liveSnapshot.metafields.nextSelectionAt,
    }).catch(() => undefined);
    await removeRequestTag(
      options.client,
      options.shopDomain,
      options.customerGid,
    );
    logger.info("flow_selection_skip", {
      shop: options.shopDomain,
      customerGid: options.customerGid,
      reason: "next_selection_not_due",
      nextEmailAt: current.nextEmailAt?.toISOString() ?? null,
    });
    return { status: "skipped", reason: "next_selection_not_due" };
  }

  if (notDue && (!hasCompletedSend || options.forceProcess)) {
    logger.info("flow_selection_due_bypass", {
      shop: options.shopDomain,
      customerGid: options.customerGid,
      forceProcess: Boolean(options.forceProcess),
      neverSent: !hasCompletedSend,
      nextEmailAt: current.nextEmailAt?.toISOString() ?? null,
    });
  }

  // One reservation per subscriber per Mon/Thu campaign slot.
  // Include processedBatchId so a new batch is reserved after ack instead of
  // re-activating the terminal EmailJob via the same idempotency key.
  const campaignSlot =
    campaignSlotStartUtc(now) ??
    (current.nextEmailAt
      ? campaignSlotStartUtc(current.nextEmailAt) ??
        nextScheduledSlot({
          after: new Date(current.nextEmailAt.getTime() - 1),
          hourUtc: SCHEDULE_HOUR_UTC,
          minuteUtc: 0,
        })
      : nextScheduledSlot({
          after: now,
          hourUtc: SCHEDULE_HOUR_UTC,
          minuteUtc: 0,
        }));
  const slotKey = campaignSlot.toISOString();
  const idempotencyKey = `flow:${current.id}:campaign:${slotKey}:${current.processedBatchId ?? "none"}`;

  const reserved = await reserveEmailBatch({
    shopId: options.shopId,
    subscriberId: current.id,
    idempotencyKey,
    batchSize: options.productsPerEmail,
    dryRun: true,
    inStockOnly: options.inStockOnly,
    intervalDays: options.intervalDays,
  });

  if (reserved.status === "subscriber_ineligible") {
    return { status: "skipped", reason: reserved.reason };
  }
  if (reserved.status === "skipped_no_products") {
    await removeRequestTag(
      options.client,
      options.shopDomain,
      options.customerGid,
    );
    return { status: "skipped", reason: "no_eligible_products" };
  }

  const job =
    reserved.status === "active_job_exists" ? reserved.job : reserved.job;
  const reused =
    reserved.status === "active_job_exists" ||
    (reserved.status === "reserved" && reserved.reused);

  // Never re-activate a terminal / already-acknowledged job.
  if (isTerminalFlowJob(job)) {
    logger.warn("flow_selection_terminal_job_reserved", {
      shop: options.shopDomain,
      batchId: job.id,
      flowStatus: job.flowStatus,
      status: job.status,
    });
    await removeRequestTag(
      options.client,
      options.shopDomain,
      options.customerGid,
    );
    return { status: "failed", reason: "terminal_job_reused" };
  }

  // Reuse an in-flight READY batch only (never ACKNOWLEDGED — that needs a new pick).
  if (job.flowStatus === FlowBatchStatus.READY) {
    // Backfill subject for older READY batches created before subject rotation.
    if (!job.selectedSubjectFlowKey) {
      const subject = await prisma.$transaction(async (tx) => {
        const selected = await selectNextEmailSubject(tx, {
          shopId: options.shopId,
          subscriberId: current.id,
          subjectCycleNumber: current.subjectCycleNumber,
        });
        if (!selected) return null;
        await tx.emailJob.update({
          where: { id: job.id },
          data: {
            selectedSubjectId: selected.id,
            selectedSubjectFlowKey: selected.flowKey,
            selectedSubjectLine: selected.subjectLine,
            selectedSubjectCycleNumber: selected.cycleNumber,
          },
        });
        if (selected.startedNewCycle) {
          await tx.subscriber.update({
            where: { id: current.id },
            data: { subjectCycleNumber: selected.cycleNumber },
          });
        }
        return selected;
      });
      if (subject) {
        await setCustomerXloxiMetafields(
          options.client,
          options.shopDomain,
          options.customerGid,
          [
            {
              key: XLOXI_METAFIELD_KEYS.subjectId,
              type: "single_line_text_field",
              value: subject.flowKey,
            },
            {
              key: XLOXI_METAFIELD_KEYS.pendingBatchId,
              type: "single_line_text_field",
              value: job.id,
            },
          ],
        );
      }
    } else {
      await setCustomerXloxiMetafields(
        options.client,
        options.shopDomain,
        options.customerGid,
        [
          {
            key: XLOXI_METAFIELD_KEYS.subjectId,
            type: "single_line_text_field",
            value: job.selectedSubjectFlowKey,
          },
          {
            key: XLOXI_METAFIELD_KEYS.pendingBatchId,
            type: "single_line_text_field",
            value: job.id,
          },
        ],
      );
    }

    // Ensure ready tag is present for Flow B, then clear request.
    if (!hasReadyTag(liveSnapshot.tags)) {
      await tagsAdd(
        options.client,
        options.shopDomain,
        options.customerGid,
        [XLOXI_TAG_READY],
      );
    }
    await removeRequestTag(
      options.client,
      options.shopDomain,
      options.customerGid,
    );
    return {
      status: "ready",
      batchId: job.id,
      productCount: job.products.length,
      reused: true,
    };
  }

  let readyTagAdded = false;
  try {
    let selectedSubjectFlowKey: string | null = job.selectedSubjectFlowKey;
    let selectedSubjectLine: string | null = job.selectedSubjectLine;

    await prisma.$transaction(async (tx) => {
      await commitProductHistoryAfterAcceptance(tx, {
        shopId: options.shopId,
        subscriberId: current.id,
        cycleNumber: job.cycleNumber,
        emailJobId: job.id,
        productIds: job.products.map((p) => p.productId),
      });

      // Reuse subject already stored on an active job; otherwise rotate.
      let subjectId = job.selectedSubjectId;
      let subjectFlowKey = job.selectedSubjectFlowKey;
      let subjectLine = job.selectedSubjectLine;
      let subjectCycle = job.selectedSubjectCycleNumber;

      if (!subjectId || !subjectFlowKey) {
        const subject = await selectNextEmailSubject(tx, {
          shopId: options.shopId,
          subscriberId: current.id,
          subjectCycleNumber: current.subjectCycleNumber,
        });
        if (!subject) {
          throw new Error("no_enabled_email_subjects");
        }
        subjectId = subject.id;
        subjectFlowKey = subject.flowKey;
        subjectLine = subject.subjectLine;
        subjectCycle = subject.cycleNumber;
        if (subject.startedNewCycle) {
          await tx.subscriber.update({
            where: { id: current.id },
            data: { subjectCycleNumber: subject.cycleNumber },
          });
        }
      }

      selectedSubjectFlowKey = subjectFlowKey;
      selectedSubjectLine = subjectLine;

      await tx.emailJob.update({
        where: { id: job.id },
        data: {
          flowStatus: FlowBatchStatus.PENDING,
          triggerSource: reused ? job.triggerSource ?? "flow_request" : "flow_request",
          status: EmailJobStatus.PENDING,
          providerName: "shopify_messaging",
          selectedSubjectId: subjectId,
          selectedSubjectFlowKey: subjectFlowKey,
          selectedSubjectLine: subjectLine,
          selectedSubjectCycleNumber: subjectCycle,
        },
      });

      await tx.subscriber.update({
        where: { id: current.id },
        data: { pendingBatchId: job.id },
      });
    });

    if (!selectedSubjectFlowKey) {
      throw new Error("subject_selection_missing_flow_key");
    }

    const handles = job.products
      .map((p) => p.handle)
      .filter((h): h is string => Boolean(h && h.trim()));

    if (handles.length === 0) {
      throw new Error("selected_products_missing_handles");
    }

    // Replace prior picks/ready only when preparing this new batch — not on ack.
    const previousSelectionTags = listCompletedSelectionTags(liveSnapshot.tags);
    if (previousSelectionTags.length > 0) {
      await tagsRemove(
        options.client,
        options.shopDomain,
        options.customerGid,
        previousSelectionTags,
      );
    }

    const pickTags = handles.map(pickTagForHandle);
    await tagsAdd(
      options.client,
      options.shopDomain,
      options.customerGid,
      pickTags,
    );

    const nextAt = calculateNextEmailAt({
      shopId: options.shopId,
      shopifyCustomerGid: options.customerGid,
      intervalDays: options.intervalDays,
      lastSuccessfulEmailAt: now,
      staggerInitial: false,
    });

    // All four picks + subject metafields must exist BEFORE xloxi-ready.
    await setCustomerXloxiMetafields(
      options.client,
      options.shopDomain,
      options.customerGid,
      [
        {
          key: XLOXI_METAFIELD_KEYS.pendingBatchId,
          type: "single_line_text_field",
          value: job.id,
        },
        {
          key: XLOXI_METAFIELD_KEYS.nextSelectionAt,
          type: "date_time",
          value: nextAt.toISOString(),
        },
        {
          key: XLOXI_METAFIELD_KEYS.subjectId,
          type: "single_line_text_field",
          value: selectedSubjectFlowKey,
        },
      ],
    );

    // Final operation: ready tag, then remove request (prevents Flow races).
    await tagsAdd(
      options.client,
      options.shopDomain,
      options.customerGid,
      [XLOXI_TAG_READY],
    );
    readyTagAdded = true;
    await removeRequestTag(
      options.client,
      options.shopDomain,
      options.customerGid,
    );

    await prisma.emailJob.update({
      where: { id: job.id },
      data: {
        flowStatus: FlowBatchStatus.READY,
        flowReadyAt: new Date(),
      },
    });

    // Advance local schedule when the batch is ready so the app scheduler
    // does not re-tag while Flow Messaging / ack is in flight.
    await prisma.subscriber.update({
      where: { id: current.id },
      data: {
        pendingBatchId: job.id,
        nextEmailAt: nextAt,
      },
    });

    logger.info("flow_selection_ready", {
      shop: options.shopDomain,
      batchId: job.id,
      products: handles.length,
      nextEmailAt: nextAt.toISOString(),
      subjectFlowKey: selectedSubjectFlowKey,
      subjectLine: selectedSubjectLine,
      reused,
    });

    return {
      status: "ready",
      batchId: job.id,
      productCount: handles.length,
      reused,
    };
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : "flow_selection_failed";
    if (!readyTagAdded) {
      // xloxi-ready was never added: roll back uncommitted ProductHistory +
      // pendingBatchId so a retry selects cleanly without burning cycle items
      // or stranding the subscriber on a failed pre-ready reservation.
      await prisma.$transaction([
        prisma.productHistory.deleteMany({
          where: { emailJobId: job.id },
        }),
        prisma.emailJob.update({
          where: { id: job.id },
          data: {
            flowStatus: FlowBatchStatus.FAILED,
            lastErrorCode: "flow_selection_failed",
            lastErrorMessage: reason.slice(0, 500),
            status: EmailJobStatus.FAILED,
            completedAt: new Date(),
          },
        }),
        prisma.subscriber.updateMany({
          where: { id: current.id, pendingBatchId: job.id },
          data: { pendingBatchId: null },
        }),
      ]);
    } else {
      // xloxi-ready WAS added before a trailing DB/tag error: Flow Workflow B
      // may already have fired! Preserve READY status + ProductHistory so we
      // NEVER blindly resend or lose delivery-uncertain tracking.
      await prisma.emailJob.update({
        where: { id: job.id },
        data: {
          flowStatus: FlowBatchStatus.READY,
          flowReadyAt: new Date(),
          lastErrorCode: "post_ready_cleanup_warning",
          lastErrorMessage: reason.slice(0, 500),
        },
      });
      await prisma.subscriber.update({
        where: { id: current.id },
        data: { pendingBatchId: job.id },
      });
      logger.warn("flow_selection_post_ready_warning", {
        shop: options.shopDomain,
        batchId: job.id,
        reason,
      });
      return {
        status: "ready",
        batchId: job.id,
        productCount: job.products.length,
        reused,
      };
    }
    // Leave xloxi-request for a safe retry on the next customers/update / drain.
    logger.error("flow_selection_failed", {
      shop: options.shopDomain,
      batchId: job.id,
      reason,
    });
    return { status: "failed", reason: "flow_selection_failed" };
  }
}

export async function acknowledgeFlowBatch(options: {
  shopId: string;
  subscriberId: string;
  batchId: string;
  intervalDays: number;
  client?: AdminGraphqlClient;
  shopDomain?: string;
  customerGid?: string;
  /** Optional current customer tags — only xloxi-ready is removed on ack. */
  selectionTags?: string[];
}): Promise<FlowSelectionResult> {
  const job = await prisma.emailJob.findFirst({
    where: {
      id: options.batchId,
      shopId: options.shopId,
      subscriberId: options.subscriberId,
    },
  });
  if (!job) {
    return { status: "skipped", reason: "batch_not_found" };
  }

  const subscriber = await prisma.subscriber.findUniqueOrThrow({
    where: { id: options.subscriberId },
  });

  const now = new Date();
  const ackAt = job.acknowledgedAt ?? now;
  const nextAt = calculateNextEmailAt({
    shopId: options.shopId,
    shopifyCustomerGid: subscriber.shopifyCustomerGid,
    intervalDays: options.intervalDays,
    lastSuccessfulEmailAt: ackAt,
    staggerInitial: false,
  });

  if (job.flowStatus === FlowBatchStatus.ACKNOWLEDGED) {
    // Repair subscriber mirror if Flow ack landed but local fields lagged.
    await prisma.subscriber.update({
      where: { id: options.subscriberId },
      data: {
        processedBatchId: job.id,
        pendingBatchId: null,
        lastProcessedAt: subscriber.lastProcessedAt ?? ackAt,
        lastSuccessfulEmailAt: subscriber.lastSuccessfulEmailAt ?? ackAt,
        nextEmailAt:
          subscriber.nextEmailAt && subscriber.nextEmailAt > now
            ? subscriber.nextEmailAt
            : nextAt,
      },
    });
    if (options.client && options.shopDomain && options.customerGid) {
      let tags = options.selectionTags;
      if (!tags) {
        const snap = await fetchCustomerFlowSnapshot(
          options.client,
          options.shopDomain,
          options.customerGid,
        );
        tags = snap?.tags ?? [];
      }
      await removeReadyTagAfterAck(
        options.client,
        options.shopDomain,
        options.customerGid,
        tags,
      );
    }
    logger.info("flow_batch_ack_repair", {
      shopId: options.shopId,
      batchId: job.id,
    });
    return { status: "acknowledged", batchId: job.id };
  }

  await prisma.$transaction(async (tx) => {
    await tx.emailJob.update({
      where: { id: job.id },
      data: {
        flowStatus: FlowBatchStatus.ACKNOWLEDGED,
        acknowledgedAt: job.acknowledgedAt ?? now,
        status: EmailJobStatus.ACCEPTED,
        completedAt: job.completedAt ?? now,
        providerName: "shopify_messaging",
      },
    });
    await tx.subscriber.update({
      where: { id: options.subscriberId },
      data: {
        processedBatchId: job.id,
        pendingBatchId: null,
        lastProcessedAt: now,
        lastSuccessfulEmailAt: now,
        nextEmailAt: nextAt,
      },
    });

    if (job.selectedSubjectId && job.selectedSubjectCycleNumber != null) {
      await commitSubjectHistoryAfterAck(tx, {
        shopId: options.shopId,
        subscriberId: options.subscriberId,
        emailSubjectId: job.selectedSubjectId,
        cycleNumber: job.selectedSubjectCycleNumber,
        emailJobId: job.id,
      });
    }
  });

  if (options.client && options.shopDomain && options.customerGid) {
    try {
      await setCustomerXloxiMetafields(
        options.client,
        options.shopDomain,
        options.customerGid,
        [
          {
            key: XLOXI_METAFIELD_KEYS.lastProcessedAt,
            type: "date_time",
            value: now.toISOString(),
          },
          {
            key: XLOXI_METAFIELD_KEYS.nextSelectionAt,
            type: "date_time",
            value: nextAt.toISOString(),
          },
        ],
      );
    } catch (error) {
      logger.warn("flow_ack_metafield_sync_failed", {
        shop: options.shopDomain,
        batchId: job.id,
        name: error instanceof Error ? error.name : "unknown",
      });
    }

    let tags = options.selectionTags;
    if (!tags) {
      const snap = await fetchCustomerFlowSnapshot(
        options.client,
        options.shopDomain,
        options.customerGid,
      );
      tags = snap?.tags ?? [];
    }
    // Do NOT remove xloxi-pick:* here — Messaging may still be rendering.
    await removeReadyTagAfterAck(
      options.client,
      options.shopDomain,
      options.customerGid,
      tags,
    );
  }

  // Note: acknowledgement ≠ confirmed email delivery.
  logger.info("flow_batch_acknowledged", {
    shopId: options.shopId,
    batchId: job.id,
    nextEmailAt: nextAt.toISOString(),
  });

  return { status: "acknowledged", batchId: job.id };
}

/**
 * Optional app-managed scheduler helper: tag one due page (≤100) with xloxi-request.
 * Prefer runEmailScheduler for full cursor + ScheduleRun resume.
 */
export async function tagDueSubscribersWithRequest(options: {
  client: AdminGraphqlClient;
  shopDomain: string;
  shopId: string;
  limit?: number;
}): Promise<{ tagged: number; skipped: number }> {
  const { fetchDueSubscriberPage, SCHEDULE_PAGE_SIZE } = await import(
    "./schedule-audience.server"
  );
  const limit = Math.min(
    SCHEDULE_PAGE_SIZE,
    Math.max(1, options.limit ?? SCHEDULE_PAGE_SIZE),
  );
  const due = await fetchDueSubscriberPage({
    shopId: options.shopId,
    pageSize: limit,
  });

  let tagged = 0;
  let skipped = 0;
  for (const sub of due) {
    try {
      await tagsAdd(
        options.client,
        options.shopDomain,
        sub.shopifyCustomerGid,
        [XLOXI_TAG_REQUEST],
      );
      tagged += 1;
      logger.info("flow_scheduler_tagged_request", {
        shop: options.shopDomain,
        subscriberId: sub.id,
      });
    } catch {
      skipped += 1;
    }
  }
  return { tagged, skipped };
}

/**
 * Safe single-customer Flow test: tags one subscriber with xloxi-request and
 * runs selection. Does not bulk-tag, does not toggle shop automation, and does
 * not reset product / subject history.
 */
export async function runSafeSingleCustomerFlowTest(options: {
  client: AdminGraphqlClient;
  shopDomain: string;
  shopId: string;
  subscriberId: string;
  productsPerEmail?: number;
  inStockOnly?: boolean;
  intervalDays?: number;
}): Promise<{
  ok: boolean;
  flow: FlowSelectionResult;
  customerGid: string;
  reconciled?: FlowSelectionResult | null;
}> {
  const subscriber = await prisma.subscriber.findFirstOrThrow({
    where: { id: options.subscriberId, shopId: options.shopId },
  });

  const intervalDays = options.intervalDays ?? 3;

  logger.info("flow_single_customer_test_start", {
    shop: options.shopDomain,
    subscriberId: subscriber.id,
    customerGid: subscriber.shopifyCustomerGid,
  });

  // First pass: reconcile stale READY/PENDING batches that Flow already
  // acknowledged (pending == processed) and clear leftover xloxi-ready tags.
  const reconciled = await processCustomerFlowUpdate({
    client: options.client,
    shopDomain: options.shopDomain,
    shopId: options.shopId,
    customerGid: subscriber.shopifyCustomerGid,
    intervalDays,
    productsPerEmail: options.productsPerEmail ?? 4,
    inStockOnly: options.inStockOnly !== false,
    automationEnabled: false,
    testMode: true,
    forceProcess: true,
  });

  await tagsAdd(
    options.client,
    options.shopDomain,
    subscriber.shopifyCustomerGid,
    [XLOXI_TAG_REQUEST],
  );

  const flow = await processCustomerFlowUpdate({
    client: options.client,
    shopDomain: options.shopDomain,
    shopId: options.shopId,
    customerGid: subscriber.shopifyCustomerGid,
    intervalDays,
    productsPerEmail: options.productsPerEmail ?? 4,
    inStockOnly: options.inStockOnly !== false,
    automationEnabled: false,
    testMode: true,
    forceProcess: true,
  });

  logger.info("flow_single_customer_test_done", {
    shop: options.shopDomain,
    subscriberId: subscriber.id,
    status: flow.status,
    reconciled: reconciled.status,
  });

  return {
    ok: flow.status === "ready",
    flow,
    customerGid: subscriber.shopifyCustomerGid,
    reconciled,
  };
}
