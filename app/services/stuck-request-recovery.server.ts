/**
 * Safe reconciliation for customers carrying a leftover `xloxi-request` tag on Shopify.
 *
 * Strict safety invariants:
 * - Never re-pulses `xloxi-ready` and never blindly resends when a `READY` or
 *   `ACKNOWLEDGED` batch already exists for the campaign slot (missing ack does
 *   NOT prove an email was never sent).
 * - Cleans up `xloxi-request` immediately for unmirrored, unsubscribed,
 *   suppressed, paused, or already-processed-in-slot customers and syncs
 *   `next_selection_at`.
 * - Only fulfils an unprocessed `xloxi-request` automatically during a live
 *   campaign window (`<= 45m` from the active Mon/Thu 14:00 UTC slot); outside
 *   that window, requires explicit `merchantApprovedRecovery: true`.
 */
import { FlowBatchStatus, MarketingConsentState } from "../lib/prisma.server";
import prisma, { withDbSaturationRetry } from "../db.server";
import { logger } from "../lib/logging.server";
import type { AdminGraphqlClient } from "../shopify/admin-graphql.server";
import { adminGraphql } from "../shopify/admin-graphql.server";
import {
  fetchCustomerFlowSnapshot,
  syncNextSelectionMetafieldIfStale,
  tagsRemove,
} from "./customer-tags-metafields.server";
import {
  acknowledgeFlowBatch,
  processCustomerFlowUpdate,
} from "./flow-selection.server";
import {
  XLOXI_TAG_READY,
  XLOXI_TAG_REQUEST,
  hasReadyTag,
  hasRequestTag,
} from "./flow-tags.server";
import { campaignSlotStartUtc } from "./consent.server";

/** Live Mon/Thu campaign window during which automatic request fulfilment is permitted. */
export const LIVE_REQUEST_RECONCILE_WINDOW_MS = 45 * 60 * 1000;

export type StuckRequestOutcome =
  | "fulfilled_ready"
  | "acknowledged_existing"
  | "cleaned_already_in_slot"
  | "cleaned_ineligible"
  | "cleaned_unmirrored"
  | "deferred_requires_merchant_approval"
  | "skipped"
  | "failed";

export type StuckRequestCustomerResult = {
  customerGid: string;
  subscriberId: string | null;
  outcome: StuckRequestOutcome;
  reason: string;
  batchId?: string | null;
};

export async function listShopifyCustomersWithRequestTag(
  client: AdminGraphqlClient,
  shopDomain: string,
  limit = 20,
): Promise<string[]> {
  const first = Math.max(1, Math.min(limit, 50));
  const { data } = await adminGraphql<{
    customers: {
      nodes: Array<{ id: string; tags: string[] }>;
    };
  }>(
    client,
    `#graphql
      query XloxiStuckRequestCustomers($first: Int!, $query: String!) {
        customers(first: $first, query: $query) {
          nodes {
            id
            tags
          }
        }
      }`,
    {
      shop: shopDomain,
      variables: {
        first,
        query: `tag:${XLOXI_TAG_REQUEST}`,
      },
    },
  );

  return (data.customers?.nodes ?? [])
    .filter((n) => hasRequestTag(n.tags ?? []))
    .map((n) => n.id);
}

export function isWithinLiveCampaignWindow(now: Date): {
  inWindow: boolean;
  slotStart: Date | null;
} {
  const slotStart = campaignSlotStartUtc(now);
  if (!slotStart) {
    return { inWindow: false, slotStart: null };
  }
  const elapsedMs = now.getTime() - slotStart.getTime();
  return {
    inWindow: elapsedMs >= 0 && elapsedMs <= LIVE_REQUEST_RECONCILE_WINDOW_MS,
    slotStart,
  };
}

export async function reconcileOneStuckRequestCustomer(options: {
  client: AdminGraphqlClient;
  shopDomain: string;
  shopId: string;
  customerGid: string;
  intervalDays: number;
  productsPerEmail: number;
  inStockOnly: boolean;
  automationEnabled: boolean;
  testMode: boolean;
  now?: Date;
  /** Must be true to process missed requests outside the 45m live campaign window. */
  merchantApprovedRecovery?: boolean;
  /** Optional explicit campaign slot start for merchant-approved recovery. */
  campaignSlotStart?: Date;
}): Promise<StuckRequestCustomerResult> {
  const now = options.now ?? new Date();
  const snap = await fetchCustomerFlowSnapshot(
    options.client,
    options.shopDomain,
    options.customerGid,
  );

  if (!snap || !hasRequestTag(snap.tags)) {
    return {
      customerGid: options.customerGid,
      subscriberId: null,
      outcome: "skipped",
      reason: "request_tag_absent",
    };
  }

  const subscriber = await withDbSaturationRetry(() =>
    prisma.subscriber.findUnique({
      where: {
        shopId_shopifyCustomerGid: {
          shopId: options.shopId,
          shopifyCustomerGid: options.customerGid,
        },
      },
    }),
  );

  if (!subscriber || subscriber.deletedAt) {
    await tagsRemove(options.client, options.shopDomain, options.customerGid, [
      XLOXI_TAG_REQUEST,
    ]).catch(() => undefined);
    return {
      customerGid: options.customerGid,
      subscriberId: subscriber?.id ?? null,
      outcome: "cleaned_unmirrored",
      reason: "subscriber_not_mirrored_or_deleted",
    };
  }

  const shopifySubscribed =
    (snap.marketingState ?? "").toUpperCase() === "SUBSCRIBED";
  if (
    !shopifySubscribed ||
    subscriber.marketingConsentState !== MarketingConsentState.SUBSCRIBED ||
    subscriber.isSuppressed ||
    subscriber.paused ||
    !subscriber.eligible
  ) {
    await tagsRemove(options.client, options.shopDomain, options.customerGid, [
      XLOXI_TAG_REQUEST,
    ]).catch(() => undefined);
    await syncNextSelectionMetafieldIfStale({
      client: options.client,
      shop: options.shopDomain,
      customerGid: options.customerGid,
      subscriberNextEmailAt: subscriber.nextEmailAt,
      shopifyNextSelectionAt: snap.metafields.nextSelectionAt,
    }).catch(() => undefined);
    return {
      customerGid: options.customerGid,
      subscriberId: subscriber.id,
      outcome: "cleaned_ineligible",
      reason: "subscriber_not_sendable",
    };
  }

  // Reconcile un-synced Shopify acknowledgement first.
  const processedId = snap.metafields.processedBatchId?.trim() || null;
  if (processedId) {
    const procJob = await prisma.emailJob.findFirst({
      where: {
        id: processedId,
        shopId: options.shopId,
        subscriberId: subscriber.id,
      },
      select: { id: true, flowStatus: true, createdAt: true },
    });
    if (procJob && procJob.flowStatus !== FlowBatchStatus.ACKNOWLEDGED) {
      await acknowledgeFlowBatch({
        shopId: options.shopId,
        subscriberId: subscriber.id,
        batchId: procJob.id,
        intervalDays: options.intervalDays,
        client: options.client,
        shopDomain: options.shopDomain,
        customerGid: options.customerGid,
        selectionTags: snap.tags,
      });
      await tagsRemove(
        options.client,
        options.shopDomain,
        options.customerGid,
        [XLOXI_TAG_REQUEST],
      ).catch(() => undefined);
      return {
        customerGid: options.customerGid,
        subscriberId: subscriber.id,
        outcome: "acknowledged_existing",
        reason: "reconciled_shopify_ack",
        batchId: procJob.id,
      };
    }
  }

  const liveWindow = isWithinLiveCampaignWindow(now);
  const slotFloor =
    options.campaignSlotStart ??
    liveWindow.slotStart ??
    new Date(now.getTime() - 24 * 60 * 60 * 1000);

  // Duplicate / delivery-uncertain guard: if ANY batch in this slot already
  // reached READY or ACKNOWLEDGED, or xloxi-ready is currently present, NEVER
  // create another batch or re-pulse xloxi-ready.
  const existingSlotBatch = await prisma.emailJob.findFirst({
    where: {
      shopId: options.shopId,
      subscriberId: subscriber.id,
      createdAt: { gte: new Date(slotFloor.getTime() - 5 * 60 * 1000) },
      OR: [
        {
          flowStatus: {
            in: [FlowBatchStatus.READY, FlowBatchStatus.ACKNOWLEDGED],
          },
        },
        { flowReadyAt: { not: null } },
      ],
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, flowStatus: true },
  });

  if (
    existingSlotBatch ||
    (hasReadyTag(snap.tags) &&
      snap.metafields.pendingBatchId &&
      snap.metafields.pendingBatchId !== snap.metafields.processedBatchId)
  ) {
    await tagsRemove(options.client, options.shopDomain, options.customerGid, [
      XLOXI_TAG_REQUEST,
    ]).catch(() => undefined);
    const refreshedSub = await prisma.subscriber.findUnique({
      where: { id: subscriber.id },
      select: { nextEmailAt: true },
    });
    await syncNextSelectionMetafieldIfStale({
      client: options.client,
      shop: options.shopDomain,
      customerGid: options.customerGid,
      subscriberNextEmailAt: refreshedSub?.nextEmailAt ?? subscriber.nextEmailAt,
      shopifyNextSelectionAt: snap.metafields.nextSelectionAt,
    }).catch(() => undefined);
    return {
      customerGid: options.customerGid,
      subscriberId: subscriber.id,
      outcome: "cleaned_already_in_slot",
      reason: existingSlotBatch
        ? `slot_batch_${existingSlotBatch.flowStatus.toLowerCase()}`
        : `in_flight_${XLOXI_TAG_READY}`,
      batchId: existingSlotBatch?.id ?? snap.metafields.pendingBatchId,
    };
  }

  // Require either active live campaign window OR explicit merchant approval.
  if (!liveWindow.inWindow && !options.merchantApprovedRecovery) {
    return {
      customerGid: options.customerGid,
      subscriberId: subscriber.id,
      outcome: "deferred_requires_merchant_approval",
      reason: "outside_live_campaign_window",
    };
  }

  const flow = await processCustomerFlowUpdate({
    client: options.client,
    shopDomain: options.shopDomain,
    shopId: options.shopId,
    customerGid: options.customerGid,
    intervalDays: options.intervalDays,
    productsPerEmail: options.productsPerEmail,
    inStockOnly: options.inStockOnly,
    automationEnabled: options.automationEnabled,
    testMode: options.testMode,
    forceProcess: false,
  });

  if (flow.status === "ready") {
    return {
      customerGid: options.customerGid,
      subscriberId: subscriber.id,
      outcome: "fulfilled_ready",
      reason: "request_fulfilled",
      batchId: flow.batchId,
    };
  }
  if (flow.status === "acknowledged") {
    return {
      customerGid: options.customerGid,
      subscriberId: subscriber.id,
      outcome: "acknowledged_existing",
      reason: "acknowledged_during_reconcile",
      batchId: flow.batchId,
    };
  }
  if (flow.status === "skipped") {
    return {
      customerGid: options.customerGid,
      subscriberId: subscriber.id,
      outcome: "skipped",
      reason: flow.reason,
    };
  }

  return {
    customerGid: options.customerGid,
    subscriberId: subscriber.id,
    outcome: "failed",
    reason: flow.reason,
  };
}

/**
 * Reconcile a bounded page of customers carrying `xloxi-request` on Shopify.
 */
export async function reconcileStuckRequestSubscribers(options: {
  client: AdminGraphqlClient;
  shopDomain: string;
  shopId: string;
  intervalDays: number;
  productsPerEmail: number;
  inStockOnly: boolean;
  automationEnabled: boolean;
  testMode: boolean;
  now?: Date;
  limit?: number;
  merchantApprovedRecovery?: boolean;
  campaignSlotStart?: Date;
}): Promise<{
  scanned: number;
  results: StuckRequestCustomerResult[];
}> {
  const gids = await listShopifyCustomersWithRequestTag(
    options.client,
    options.shopDomain,
    options.limit ?? 15,
  );

  const results: StuckRequestCustomerResult[] = [];
  for (const customerGid of gids) {
    const res = await reconcileOneStuckRequestCustomer({
      ...options,
      customerGid,
    });
    results.push(res);
  }

  if (gids.length > 0) {
    logger.info("stuck_request_reconcile_pass", {
      shop: options.shopDomain,
      scanned: gids.length,
      fulfilled: results.filter((r) => r.outcome === "fulfilled_ready").length,
      cleaned: results.filter((r) => r.outcome.startsWith("cleaned_")).length,
      deferredApproval: results.filter(
        (r) => r.outcome === "deferred_requires_merchant_approval",
      ).length,
      failed: results.filter((r) => r.outcome === "failed").length,
    });
  }

  return { scanned: gids.length, results };
}
