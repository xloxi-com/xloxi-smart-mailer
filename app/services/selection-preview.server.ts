/**
 * Preview / test batch helpers for Random Selection admin UI.
 * Preview never writes tags until the merchant confirms “Prepare test batch”.
 * Subscriber search is server-side + paginated (supports 10k+ rows).
 */
import type { Prisma, Subscriber } from "@prisma/client";
import prisma from "../db.server";
import { MarketingConsentState } from "../lib/prisma.server";
import {
  DEFAULT_BATCH_SIZE,
  planCycleSelection,
} from "./random-engine.server";
import {
  runSafeSingleCustomerFlowTest,
  type FlowSelectionResult,
} from "./flow-selection.server";
import type { AdminGraphqlClient } from "../shopify/admin-graphql.server";

export const SELECTION_SEARCH_PAGE_SIZE = 25;

export type TestSubscriberRow = {
  id: string;
  emailNormalized: string;
  shopifyCustomerGid: string;
  marketingConsentState: string;
  isSuppressed: boolean;
  eligible: boolean;
  paused: boolean;
  currentCycleNumber: number;
  nextEmailAt: string | null;
  pendingBatchId: string | null;
  selectable: boolean;
  blockReason: string | null;
};

export type TestSubscriberSearchResult = {
  total: number;
  page: number;
  pageSize: number;
  q: string;
  rows: TestSubscriberRow[];
};

/** Why a customer cannot be used for a Flow test batch. */
export function getSelectionBlockReason(
  subscriber: Pick<
    Subscriber,
    | "marketingConsentState"
    | "isSuppressed"
    | "eligible"
    | "paused"
    | "deletedAt"
  >,
): string | null {
  if (subscriber.deletedAt) return "customer_deleted";
  if (subscriber.isSuppressed) return "customer_suppressed";
  if (subscriber.marketingConsentState !== MarketingConsentState.SUBSCRIBED) {
    return "marketing_not_subscribed";
  }
  if (subscriber.paused) return "customer_paused";
  if (!subscriber.eligible) return "customer_ineligible";
  return null;
}

export function isSubscriberSelectable(
  subscriber: Pick<
    Subscriber,
    | "marketingConsentState"
    | "isSuppressed"
    | "eligible"
    | "paused"
    | "deletedAt"
  >,
): boolean {
  return getSelectionBlockReason(subscriber) == null;
}

function buildSubscriberSearchWhere(
  shopId: string,
  q?: string | null,
): Prisma.SubscriberWhereInput {
  const where: Prisma.SubscriberWhereInput = {
    shopId,
    deletedAt: null,
  };

  const raw = q?.trim() ?? "";
  if (!raw) return where;

  const lowered = raw.toLowerCase();
  const or: Prisma.SubscriberWhereInput[] = [
    { emailNormalized: { contains: lowered } },
    { shopifyCustomerGid: { contains: raw } },
  ];

  // Allow searching by bare numeric Shopify customer id.
  const digits = raw.replace(/\D/g, "");
  if (digits.length >= 6) {
    or.push({ shopifyCustomerGid: { contains: `Customer/${digits}` } });
  }

  where.OR = or;
  return where;
}

function toTestSubscriberRow(
  row: {
    id: string;
    emailNormalized: string;
    shopifyCustomerGid: string;
    marketingConsentState: Subscriber["marketingConsentState"];
    isSuppressed: boolean;
    eligible: boolean;
    paused: boolean;
    currentCycleNumber: number;
    nextEmailAt: Date | null;
    pendingBatchId: string | null;
    deletedAt: Date | null;
  },
): TestSubscriberRow {
  const blockReason = getSelectionBlockReason(row);
  return {
    id: row.id,
    emailNormalized: row.emailNormalized,
    shopifyCustomerGid: row.shopifyCustomerGid,
    marketingConsentState: row.marketingConsentState,
    isSuppressed: row.isSuppressed,
    eligible: row.eligible,
    paused: row.paused,
    currentCycleNumber: row.currentCycleNumber,
    nextEmailAt: row.nextEmailAt?.toISOString() ?? null,
    pendingBatchId: row.pendingBatchId,
    selectable: blockReason == null,
    blockReason,
  };
}

/**
 * Server-side searchable subscriber list for the Random Selection UI.
 * Searches all non-deleted subscribers (not limited to the first 50).
 */
export async function searchTestSubscribers(options: {
  shopId: string;
  q?: string | null;
  page?: number;
  pageSize?: number;
}): Promise<TestSubscriberSearchResult> {
  const page = Math.max(options.page ?? 1, 1);
  const pageSize = Math.min(
    Math.max(options.pageSize ?? SELECTION_SEARCH_PAGE_SIZE, 1),
    50,
  );
  const q = options.q?.trim() ?? "";
  const where = buildSubscriberSearchWhere(options.shopId, q);

  const [total, rows] = await Promise.all([
    prisma.subscriber.count({ where }),
    prisma.subscriber.findMany({
      where,
      orderBy: [{ emailNormalized: "asc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        emailNormalized: true,
        shopifyCustomerGid: true,
        marketingConsentState: true,
        isSuppressed: true,
        eligible: true,
        paused: true,
        currentCycleNumber: true,
        nextEmailAt: true,
        pendingBatchId: true,
        deletedAt: true,
      },
    }),
  ]);

  return {
    total,
    page,
    pageSize,
    q,
    rows: rows.map(toTestSubscriberRow),
  };
}

/** @deprecated Prefer searchTestSubscribers — kept for call-site compatibility. */
export async function listTestSubscribers(shopId: string, q?: string | null) {
  const result = await searchTestSubscribers({ shopId, q, page: 1, pageSize: 50 });
  return result.rows;
}

async function loadSelectableSubscriber(shopId: string, subscriberId: string) {
  const subscriber = await prisma.subscriber.findFirst({
    where: { id: subscriberId, shopId, deletedAt: null },
  });
  if (!subscriber) {
    throw new Error("Subscriber not found");
  }
  const blockReason = getSelectionBlockReason(subscriber);
  if (blockReason) {
    throw new Error(blockReason);
  }
  return subscriber;
}

export async function previewRandomSelection(options: {
  shopId: string;
  subscriberId: string;
  batchSize?: number;
  inStockOnly?: boolean;
}) {
  const subscriber = await loadSelectableSubscriber(
    options.shopId,
    options.subscriberId,
  );

  // Preview is read-only. Do NOT use interactive $transaction here —
  // Workers + Hyperdrive (and Supabase transaction-mode poolers) hang those
  // sessions with a single-connection pg Pool (see product-sync.server.ts).
  return planCycleSelection(prisma, {
    shopId: options.shopId,
    subscriberId: subscriber.id,
    currentCycleNumber: subscriber.currentCycleNumber,
    batchSize: options.batchSize ?? DEFAULT_BATCH_SIZE,
    inStockOnly: options.inStockOnly !== false,
  });
}

export async function prepareTestBatch(options: {
  client: AdminGraphqlClient;
  shopDomain: string;
  shopId: string;
  subscriberId: string;
  batchSize?: number;
  inStockOnly?: boolean;
  intervalDays?: number;
}): Promise<{
  ok: boolean;
  flow: FlowSelectionResult;
  reserved?: { status: string; job?: { id: string } };
}> {
  // Reject unsubscribed / suppressed / paused before any Shopify writes.
  await loadSelectableSubscriber(options.shopId, options.subscriberId);

  const result = await runSafeSingleCustomerFlowTest({
    client: options.client,
    shopDomain: options.shopDomain,
    shopId: options.shopId,
    subscriberId: options.subscriberId,
    productsPerEmail: options.batchSize ?? DEFAULT_BATCH_SIZE,
    inStockOnly: options.inStockOnly !== false,
    intervalDays: options.intervalDays ?? 3,
  });

  return {
    ok: result.ok,
    flow: result.flow,
    reserved:
      result.flow.status === "ready" || result.flow.status === "acknowledged"
        ? { status: result.flow.status, job: { id: result.flow.batchId } }
        : { status: result.flow.status },
  };
}
