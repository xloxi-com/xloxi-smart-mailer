/**
 * Cursor-paginated due-audience queries for Mon/Thu scheduling.
 * Page size aligns with Shopify Flow Get customer data (100).
 */
import { MarketingConsentState } from "../lib/prisma.server";
import prisma from "../db.server";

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

export async function countDueSubscribers(
  shopId: string,
  now: Date = new Date(),
): Promise<number> {
  return prisma.subscriber.count({
    where: dueWhere(shopId, now),
  });
}

function dueWhere(shopId: string, now: Date) {
  return {
    shopId,
    deletedAt: null,
    eligible: true,
    isSuppressed: false,
    paused: false,
    marketingConsentState: MarketingConsentState.SUBSCRIBED,
    pendingBatchId: null,
    OR: [{ nextEmailAt: null }, { nextEmailAt: { lte: now } }],
  };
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
        AND ("nextEmailAt" IS NULL OR "nextEmailAt" <= ${now})
      ORDER BY "nextEmailAt" ASC NULLS FIRST, id ASC
      LIMIT ${pageSize}
    `;
  }

  const cursorAt = cursor.nextEmailAt;
  if (cursorAt == null) {
    // Still in NULLS FIRST null group, then all dated due rows.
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
        AND ("nextEmailAt" IS NULL OR "nextEmailAt" <= ${now})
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
      AND "nextEmailAt" <= ${now}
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
