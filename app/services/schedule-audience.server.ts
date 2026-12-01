/**
 * Cursor-paginated due-audience queries for Mon/Thu scheduling.
 * Page size aligns with Shopify Flow Get customer data (100).
 *
 * Business rule: every eligible subscribed customer is due for each Mon/Thu
 * 14:00 UTC campaign. Same-day stagger minutes stay inside the campaign window.
 * Unresolved pendingBatchId rows are excluded (duplicate protection).
 */
import { MarketingConsentState } from "../lib/prisma.server";
import prisma from "../db.server";
import { dueDeadlineUtc } from "./consent.server";

export const SCHEDULE_PAGE_SIZE = 100;

export type DueSubscriberRow = {
  id: string;
  shopifyCustomerGid: string;
  nextEmailAt: Date | null;
};

export type DueCursor = {
  id: string;
  nextEmailAt: Date | null;
};

export function encodeDueCursor(row: DueSubscriberRow): DueCursor {
  return { id: row.id, nextEmailAt: row.nextEmailAt };
}

export function scheduleDateUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Inclusive due predicate for a scheduler/forecast instant.
 * Uses campaign-window deadline on Mon/Thu so 14:xx stagger still counts.
 */
export function dueWhere(shopId: string, asOf: Date = new Date()) {
  const deadline = dueDeadlineUtc(asOf);
  return {
    shopId,
    deletedAt: null,
    eligible: true,
    isSuppressed: false,
    paused: false,
    marketingConsentState: MarketingConsentState.SUBSCRIBED,
    pendingBatchId: null,
    OR: [{ nextEmailAt: null }, { nextEmailAt: { lt: deadline } }],
  };
}

export async function countDueSubscribers(
  shopId: string,
  now: Date = new Date(),
): Promise<number> {
  return prisma.subscriber.count({
    where: dueWhere(shopId, now),
  });
}

/**
 * Keyset page ordered by nextEmailAt ASC NULLS FIRST, id ASC.
 */
export async function fetchDueSubscriberPage(options: {
  shopId: string;
  now?: Date;
  pageSize?: number;
  cursor?: DueCursor | null;
}): Promise<DueSubscriberRow[]> {
  const now = options.now ?? new Date();
  const deadline = dueDeadlineUtc(now);
  const pageSize = Math.min(
    SCHEDULE_PAGE_SIZE,
    Math.max(1, options.pageSize ?? SCHEDULE_PAGE_SIZE),
  );
  const cursor = options.cursor ?? null;

  if (!cursor) {
    return prisma.$queryRaw<DueSubscriberRow[]>`
      SELECT id, "shopifyCustomerGid", "nextEmailAt"
      FROM "Subscriber"
      WHERE "shopId" = ${options.shopId}
        AND "deletedAt" IS NULL
        AND eligible = true
        AND "isSuppressed" = false
        AND paused = false
        AND "marketingConsentState" = 'SUBSCRIBED'
        AND "pendingBatchId" IS NULL
        AND ("nextEmailAt" IS NULL OR "nextEmailAt" < ${deadline})
      ORDER BY "nextEmailAt" ASC NULLS FIRST, id ASC
      LIMIT ${pageSize}
    `;
  }

  const cursorAt = cursor.nextEmailAt;
  if (cursorAt == null) {
    return prisma.$queryRaw<DueSubscriberRow[]>`
      SELECT id, "shopifyCustomerGid", "nextEmailAt"
      FROM "Subscriber"
      WHERE "shopId" = ${options.shopId}
        AND "deletedAt" IS NULL
        AND eligible = true
        AND "isSuppressed" = false
        AND paused = false
        AND "marketingConsentState" = 'SUBSCRIBED'
        AND "pendingBatchId" IS NULL
        AND ("nextEmailAt" IS NULL OR "nextEmailAt" < ${deadline})
        AND (
          ("nextEmailAt" IS NULL AND id > ${cursor.id})
          OR ("nextEmailAt" IS NOT NULL)
        )
      ORDER BY "nextEmailAt" ASC NULLS FIRST, id ASC
      LIMIT ${pageSize}
    `;
  }

  return prisma.$queryRaw<DueSubscriberRow[]>`
    SELECT id, "shopifyCustomerGid", "nextEmailAt"
    FROM "Subscriber"
    WHERE "shopId" = ${options.shopId}
      AND "deletedAt" IS NULL
      AND eligible = true
      AND "isSuppressed" = false
      AND paused = false
      AND "marketingConsentState" = 'SUBSCRIBED'
      AND "pendingBatchId" IS NULL
      AND "nextEmailAt" IS NOT NULL
      AND "nextEmailAt" < ${deadline}
      AND (
        ("nextEmailAt" > ${cursorAt})
        OR ("nextEmailAt" = ${cursorAt} AND id > ${cursor.id})
      )
    ORDER BY "nextEmailAt" ASC NULLS FIRST, id ASC
    LIMIT ${pageSize}
  `;
}

export async function countTaggedSince(
  shopId: string,
  since: Date,
): Promise<number> {
  return prisma.emailJob.count({
    where: {
      shopId,
      triggerSource: { in: ["flow_request", "app_scheduler"] },
      createdAt: { gte: since },
    },
  });
}
