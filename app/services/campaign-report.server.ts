/**
 * Read-only Campaign Report service.
 * Reports expected, processed, acknowledged, pending, failed, and remaining
 * subscriber counts, exact failure reasons, webhook queue health, and
 * searchable/paginated audience status for any Mon/Thu 14:00 UTC campaign.
 */
import type { Prisma as PrismaTypes } from "@prisma/client";
import prisma, { withDbSaturationRetry } from "../db.server";
import { Prisma } from "../lib/prisma.server";
import { toMerchantSafeError } from "../lib/safe-error.server";
import {
  campaignStatusLabel,
  type CampaignCustomerStatus,
  type CampaignFilterStatus,
} from "../utils/campaign-report";
import {
  campaignSlotEndExclusive,
  SCHEDULE_HOUR_UTC,
  SCHEDULE_WEEKDAYS_UTC,
} from "./consent.server";
import {
  customerDisplayName,
  formatInTimeZone,
  SRI_LANKA_TIMEZONE,
} from "./upcoming-campaign.server";

export const CAMPAIGN_REPORT_PAGE_SIZE = 25;

export type CampaignFailureReasonItem = {
  source: "email_job" | "webhook";
  code: string;
  message: string;
  count: number;
};

export type CampaignReportSummary = {
  scheduleDate: string;
  slotStartIso: string;
  slotEndIso: string;
  slotSriLankaLabel: string;
  slotStoreLabel: string;
  storeTimezone: string;
  scheduleRunStatus: string | null;
  taggedCount: number;
  expectedCount: number;
  processedCount: number;
  acknowledgedCount: number;
  pendingCount: number;
  readyCount: number;
  pendingSelectionCount: number;
  failedCount: number;
  remainingCount: number;
  missedEligibleCount: number;
  completionPct: number;
  webhooks: {
    succeeded: number;
    pending: number;
    processing: number;
    failed: number;
    skipped: number;
  };
  failureReasons: CampaignFailureReasonItem[];
  availableDates: string[];
  readOnly: true;
};

export type CampaignReportCustomerRow = {
  subscriberId: string;
  shopifyCustomerGid: string;
  customerName: string;
  email: string;
  marketingConsentState: string;
  status: CampaignCustomerStatus;
  batchId: string | null;
  batchCreatedAt: string | null;
  subjectFlowKey: string | null;
  productCount: number;
  nextEmailAt: string | null;
  lastEmailAt: string | null;
  failureReason: string | null;
};

/**
 * Most recent Mon/Thu 14:00 UTC campaign slot at or before `now`.
 */
export function resolveLatestCampaignSlotStart(now: Date = new Date()): Date {
  for (let backDays = 0; backDays <= 7; backDays++) {
    const candidate = new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() - backDays,
        SCHEDULE_HOUR_UTC,
        0,
        0,
        0,
      ),
    );
    if (
      (SCHEDULE_WEEKDAYS_UTC as readonly number[]).includes(
        candidate.getUTCDay(),
      ) &&
      candidate.getTime() <= now.getTime()
    ) {
      return candidate;
    }
  }
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      SCHEDULE_HOUR_UTC,
      0,
      0,
      0,
    ),
  );
}

export function parseScheduleDateToSlotStart(
  scheduleDate: string | null | undefined,
  fallbackNow: Date = new Date(),
): { scheduleDate: string; slotStart: Date; slotFloor: Date; slotEnd: Date } {
  const trimmed = scheduleDate?.trim() ?? "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = new Date(`${trimmed}T14:00:00.000Z`);
    if (!Number.isNaN(parsed.getTime())) {
      return {
        scheduleDate: trimmed,
        slotStart: parsed,
        slotFloor: new Date(parsed.getTime() - 5 * 60 * 1000),
        slotEnd: campaignSlotEndExclusive(parsed),
      };
    }
  }
  const latest = resolveLatestCampaignSlotStart(fallbackNow);
  const isoDate = latest.toISOString().slice(0, 10);
  return {
    scheduleDate: isoDate,
    slotStart: latest,
    slotFloor: new Date(latest.getTime() - 5 * 60 * 1000),
    slotEnd: campaignSlotEndExclusive(latest),
  };
}

function toInt(v: number | bigint | null | undefined): number {
  if (v == null) return 0;
  return typeof v === "bigint" ? Number(v) : v;
}

export async function getCampaignReportSummary(options: {
  shopId: string;
  scheduleDate?: string | null;
  storeTimezone?: string;
  now?: Date;
}): Promise<CampaignReportSummary> {
  const now = options.now ?? new Date();
  const storeTimezone = options.storeTimezone || "UTC";

  const recentRuns = await withDbSaturationRetry(() =>
    prisma.scheduleRun.findMany({
      where: {
        shopId: options.shopId,
        NOT: { scheduleDate: { startsWith: "smoke:" } },
      },
      orderBy: { scheduleDate: "desc" },
      take: 12,
      select: {
        scheduleDate: true,
        status: true,
        eligibleTotal: true,
        queued: true,
      },
    }),
  );

  const defaultDate =
    options.scheduleDate?.trim() ||
    recentRuns[0]?.scheduleDate ||
    resolveLatestCampaignSlotStart(now).toISOString().slice(0, 10);

  const window = parseScheduleDateToSlotStart(defaultDate, now);
  const matchingRun =
    recentRuns.find((r) => r.scheduleDate === window.scheduleDate) ?? null;

  type AggRow = {
    active_eligible: number;
    acknowledged_subs: number;
    ready_subs: number;
    pending_subs: number;
    failed_only_subs: number;
    missed_eligible_subs: number;
    wh_succeeded: number;
    wh_pending: number;
    wh_processing: number;
    wh_failed: number;
    wh_skipped: number;
  };

  const [aggRows, jobFailures, webhookFailures] = await Promise.all([
    withDbSaturationRetry(() =>
      prisma.$queryRaw<AggRow[]>`
        WITH slot_jobs AS (
          SELECT
            ej."subscriberId",
            MAX(CASE
              WHEN ej."flowStatus" = 'ACKNOWLEDGED' THEN 4
              WHEN ej."flowStatus" = 'READY' THEN 3
              WHEN ej."flowStatus" = 'PENDING' THEN 2
              WHEN ej."flowStatus" = 'FAILED' OR ej.status = 'FAILED' THEN 1
              ELSE 0
            END) AS best_rank
          FROM "EmailJob" ej
          WHERE ej."shopId" = ${options.shopId}
            AND ej."createdAt" >= ${window.slotFloor}
            AND ej."createdAt" < ${window.slotEnd}
          GROUP BY ej."subscriberId"
        )
        SELECT
          (SELECT COUNT(*)::int FROM "Subscriber" s
            WHERE s."shopId" = ${options.shopId}
              AND s."deletedAt" IS NULL
              AND s.eligible = true
              AND s."isSuppressed" = false
              AND s.paused = false
              AND s."marketingConsentState" = 'SUBSCRIBED') AS active_eligible,
          COALESCE((SELECT COUNT(*)::int FROM slot_jobs WHERE best_rank = 4), 0) AS acknowledged_subs,
          COALESCE((SELECT COUNT(*)::int FROM slot_jobs WHERE best_rank = 3), 0) AS ready_subs,
          COALESCE((SELECT COUNT(*)::int FROM slot_jobs WHERE best_rank = 2), 0) AS pending_subs,
          COALESCE((SELECT COUNT(*)::int FROM slot_jobs WHERE best_rank = 1), 0) AS failed_only_subs,
          (SELECT COUNT(*)::int FROM "Subscriber" s
            LEFT JOIN slot_jobs sj ON sj."subscriberId" = s.id
            WHERE s."shopId" = ${options.shopId}
              AND s."deletedAt" IS NULL
              AND s.eligible = true
              AND s."isSuppressed" = false
              AND s.paused = false
              AND s."marketingConsentState" = 'SUBSCRIBED'
              AND COALESCE(sj.best_rank, 0) < 2) AS missed_eligible_subs,
          (SELECT COUNT(*)::int FROM "WebhookEvent" w
            WHERE w."shopId" = ${options.shopId}
              AND w."createdAt" >= ${window.slotFloor}
              AND w."createdAt" < ${window.slotEnd}
              AND w.status = 'SUCCEEDED') AS wh_succeeded,
          (SELECT COUNT(*)::int FROM "WebhookEvent" w
            WHERE w."shopId" = ${options.shopId}
              AND w."createdAt" >= ${window.slotFloor}
              AND w."createdAt" < ${window.slotEnd}
              AND w.status = 'PENDING') AS wh_pending,
          (SELECT COUNT(*)::int FROM "WebhookEvent" w
            WHERE w."shopId" = ${options.shopId}
              AND w."createdAt" >= ${window.slotFloor}
              AND w."createdAt" < ${window.slotEnd}
              AND w.status = 'PROCESSING') AS wh_processing,
          (SELECT COUNT(*)::int FROM "WebhookEvent" w
            WHERE w."shopId" = ${options.shopId}
              AND w."createdAt" >= ${window.slotFloor}
              AND w."createdAt" < ${window.slotEnd}
              AND w.status = 'FAILED') AS wh_failed,
          (SELECT COUNT(*)::int FROM "WebhookEvent" w
            WHERE w."shopId" = ${options.shopId}
              AND w."createdAt" >= ${window.slotFloor}
              AND w."createdAt" < ${window.slotEnd}
              AND w.status = 'SKIPPED') AS wh_skipped
      `,
    ),
    withDbSaturationRetry(() =>
      prisma.$queryRaw<
        Array<{ code: string | null; message: string | null; cnt: number }>
      >`
        SELECT
          COALESCE("lastErrorCode", 'failed') AS code,
          COALESCE(LEFT("lastErrorMessage", 160), 'Batch failed') AS message,
          COUNT(*)::int AS cnt
        FROM "EmailJob"
        WHERE "shopId" = ${options.shopId}
          AND "createdAt" >= ${window.slotFloor}
          AND "createdAt" < ${window.slotEnd}
          AND ("flowStatus" = 'FAILED' OR status = 'FAILED')
        GROUP BY 1, 2
        ORDER BY cnt DESC
        LIMIT 10
      `,
    ),
    withDbSaturationRetry(() =>
      prisma.$queryRaw<Array<{ topic: string; message: string | null; cnt: number }>>`
        SELECT
          topic,
          COALESCE(LEFT("lastError", 160), 'Webhook failed') AS message,
          COUNT(*)::int AS cnt
        FROM "WebhookEvent"
        WHERE "shopId" = ${options.shopId}
          AND "createdAt" >= ${window.slotFloor}
          AND "createdAt" < ${window.slotEnd}
          AND status = 'FAILED'
        GROUP BY 1, 2
        ORDER BY cnt DESC
        LIMIT 10
      `,
    ),
  ]);

  const agg = aggRows[0];
  const activeEligible = toInt(agg?.active_eligible);
  const acknowledgedCount = toInt(agg?.acknowledged_subs);
  const readyCount = toInt(agg?.ready_subs);
  const pendingSelectionCount = toInt(agg?.pending_subs);
  const pendingCount = readyCount + pendingSelectionCount;
  const failedCount = toInt(agg?.failed_only_subs);
  const processedCount = acknowledgedCount + pendingCount + failedCount;
  const missedEligibleCount = toInt(agg?.missed_eligible_subs);

  const expectedCount =
    matchingRun && matchingRun.eligibleTotal > 0
      ? Math.max(matchingRun.eligibleTotal, acknowledgedCount + pendingCount)
      : Math.max(activeEligible, acknowledgedCount + pendingCount);

  const remainingCount = Math.max(
    0,
    expectedCount - acknowledgedCount - pendingCount,
  );

  const completionPct =
    expectedCount > 0
      ? Math.min(
          100,
          Math.round(((acknowledgedCount + readyCount) / expectedCount) * 100),
        )
      : 0;

  const failureReasons: CampaignFailureReasonItem[] = [
    ...jobFailures.map((r) => ({
      source: "email_job" as const,
      code: r.code ?? "failed",
      message: toMerchantSafeError(r.message ?? "Batch failed"),
      count: toInt(r.cnt),
    })),
    ...webhookFailures.map((r) => ({
      source: "webhook" as const,
      code: r.topic,
      message: toMerchantSafeError(r.message ?? "Webhook failed"),
      count: toInt(r.cnt),
    })),
  ];

  const availableDates = Array.from(
    new Set([
      window.scheduleDate,
      ...recentRuns.map((r) => r.scheduleDate),
    ]),
  );

  return {
    scheduleDate: window.scheduleDate,
    slotStartIso: window.slotStart.toISOString(),
    slotEndIso: window.slotEnd.toISOString(),
    slotSriLankaLabel: formatInTimeZone(window.slotStart, SRI_LANKA_TIMEZONE),
    slotStoreLabel: formatInTimeZone(window.slotStart, storeTimezone),
    storeTimezone,
    scheduleRunStatus: matchingRun?.status ?? null,
    taggedCount: matchingRun?.queued ?? processedCount,
    expectedCount,
    processedCount,
    acknowledgedCount,
    pendingCount,
    readyCount,
    pendingSelectionCount,
    failedCount,
    remainingCount,
    missedEligibleCount,
    completionPct,
    webhooks: {
      succeeded: toInt(agg?.wh_succeeded),
      pending: toInt(agg?.wh_pending),
      processing: toInt(agg?.wh_processing),
      failed: toInt(agg?.wh_failed),
      skipped: toInt(agg?.wh_skipped),
    },
    failureReasons,
    availableDates,
    readOnly: true,
  };
}

type RawAudienceRow = {
  subscriber_id: string;
  shopify_customer_gid: string;
  email: string;
  consent_state: string;
  next_email_at: Date | null;
  last_email_at: Date | null;
  batch_id: string | null;
  batch_created_at: Date | null;
  flow_status: string | null;
  job_status: string | null;
  subject_flow_key: string | null;
  product_count: number | null;
  error_code: string | null;
  error_message: string | null;
  derived_status: CampaignCustomerStatus;
};

function statusFilterSql(status: CampaignFilterStatus): PrismaTypes.Sql {
  switch (status) {
    case "acknowledged":
      return Prisma.sql`AND derived_status = 'acknowledged'`;
    case "pending":
      return Prisma.sql`AND derived_status IN ('ready', 'pending')`;
    case "failed":
      return Prisma.sql`AND derived_status = 'failed'`;
    case "remaining":
      return Prisma.sql`AND derived_status = 'remaining'`;
    case "all":
    default:
      return Prisma.empty;
  }
}

export async function listCampaignReportCustomers(options: {
  shopId: string;
  scheduleDate?: string | null;
  status?: CampaignFilterStatus;
  q?: string | null;
  page?: number;
  pageSize?: number;
  now?: Date;
}): Promise<{
  total: number;
  page: number;
  pageSize: number;
  rows: CampaignReportCustomerRow[];
}> {
  const now = options.now ?? new Date();
  const window = parseScheduleDateToSlotStart(options.scheduleDate, now);
  const page = Math.max(1, options.page ?? 1);
  const pageSize = Math.min(
    100,
    Math.max(1, options.pageSize ?? CAMPAIGN_REPORT_PAGE_SIZE),
  );
  const offset = (page - 1) * pageSize;
  const search = options.q?.trim().toLowerCase() ?? "";
  const searchSql = search
    ? Prisma.sql`AND (s."emailNormalized" LIKE ${`%${search}%`} OR LOWER(s."shopifyCustomerGid") LIKE ${`%${search}%`})`
    : Prisma.empty;
  const filterSql = statusFilterSql(options.status ?? "all");

  const baseCte = Prisma.sql`
    WITH ranked_jobs AS (
      SELECT
        ej.id AS batch_id,
        ej."subscriberId",
        ej."createdAt" AS batch_created_at,
        ej."flowStatus"::text AS flow_status,
        ej.status::text AS job_status,
        ej."selectedSubjectFlowKey" AS subject_flow_key,
        ej."lastErrorCode" AS error_code,
        ej."lastErrorMessage" AS error_message,
        (SELECT COUNT(*)::int FROM "EmailJobProduct" p WHERE p."emailJobId" = ej.id) AS product_count,
        ROW_NUMBER() OVER (
          PARTITION BY ej."subscriberId"
          ORDER BY
            CASE
              WHEN ej."flowStatus" = 'ACKNOWLEDGED' THEN 4
              WHEN ej."flowStatus" = 'READY' THEN 3
              WHEN ej."flowStatus" = 'PENDING' THEN 2
              WHEN ej."flowStatus" = 'FAILED' OR ej.status = 'FAILED' THEN 1
              ELSE 0
            END DESC,
            ej."createdAt" DESC
        ) AS rn
      FROM "EmailJob" ej
      WHERE ej."shopId" = ${options.shopId}
        AND ej."createdAt" >= ${window.slotFloor}
        AND ej."createdAt" < ${window.slotEnd}
    ),
    audience AS (
      SELECT
        s.id AS subscriber_id,
        s."shopifyCustomerGid" AS shopify_customer_gid,
        s.email AS email,
        s."marketingConsentState"::text AS consent_state,
        s."nextEmailAt" AS next_email_at,
        s."lastSuccessfulEmailAt" AS last_email_at,
        rj.batch_id,
        rj.batch_created_at,
        rj.flow_status,
        rj.job_status,
        rj.subject_flow_key,
        rj.product_count,
        rj.error_code,
        rj.error_message,
        CASE
          WHEN rj.flow_status = 'ACKNOWLEDGED' THEN 'acknowledged'
          WHEN rj.flow_status = 'READY' THEN 'ready'
          WHEN rj.flow_status = 'PENDING' THEN 'pending'
          WHEN rj.flow_status = 'FAILED' OR rj.job_status = 'FAILED' THEN 'failed'
          ELSE 'remaining'
        END AS derived_status
      FROM "Subscriber" s
      LEFT JOIN ranked_jobs rj ON rj."subscriberId" = s.id AND rj.rn = 1
      WHERE s."shopId" = ${options.shopId}
        AND s."deletedAt" IS NULL
        AND (
          rj.batch_id IS NOT NULL
          OR (
            s.eligible = true
            AND s."isSuppressed" = false
            AND s.paused = false
            AND s."marketingConsentState" = 'SUBSCRIBED'
          )
        )
        ${searchSql}
    )
  `;

  const [countRows, dataRows] = await Promise.all([
    withDbSaturationRetry(() =>
      prisma.$queryRaw<Array<{ total: number }>>`
        ${baseCte}
        SELECT COUNT(*)::int AS total
        FROM audience
        WHERE TRUE ${filterSql}
      `,
    ),
    withDbSaturationRetry(() =>
      prisma.$queryRaw<RawAudienceRow[]>`
        ${baseCte}
        SELECT *
        FROM audience
        WHERE TRUE ${filterSql}
        ORDER BY
          CASE derived_status
            WHEN 'failed' THEN 1
            WHEN 'remaining' THEN 2
            WHEN 'pending' THEN 3
            WHEN 'ready' THEN 4
            ELSE 5
          END ASC,
          email ASC
        LIMIT ${pageSize}
        OFFSET ${offset}
      `,
    ),
  ]);

  const rows: CampaignReportCustomerRow[] = dataRows.map((r) => ({
    subscriberId: r.subscriber_id,
    shopifyCustomerGid: r.shopify_customer_gid,
    customerName: customerDisplayName(r.email),
    email: r.email,
    marketingConsentState: r.consent_state,
    status: r.derived_status,
    batchId: r.batch_id,
    batchCreatedAt: r.batch_created_at?.toISOString() ?? null,
    subjectFlowKey: r.subject_flow_key,
    productCount: toInt(r.product_count),
    nextEmailAt: r.next_email_at?.toISOString() ?? null,
    lastEmailAt: r.last_email_at?.toISOString() ?? null,
    failureReason:
      r.derived_status === "failed"
        ? toMerchantSafeError(
            r.error_message || r.error_code || "Selection failed",
          )
        : null,
  }));

  return {
    total: toInt(countRows[0]?.total),
    page,
    pageSize,
    rows,
  };
}

function escapeCsvCell(val: string | number | null | undefined): string {
  const s = val == null ? "" : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export async function exportCampaignReportCsv(options: {
  shopId: string;
  scheduleDate?: string | null;
  status?: CampaignFilterStatus;
  q?: string | null;
  now?: Date;
}): Promise<string> {
  const data = await listCampaignReportCustomers({
    ...options,
    page: 1,
    pageSize: 100,
  });
  const totalPages = Math.ceil(data.total / 100);
  const allRows = [...data.rows];
  for (let p = 2; p <= Math.min(totalPages, 100); p++) {
    const next = await listCampaignReportCustomers({
      ...options,
      page: p,
      pageSize: 100,
    });
    allRows.push(...next.rows);
  }

  const header = [
    "customer_gid",
    "email",
    "consent",
    "campaign_status",
    "batch_id",
    "subject_id",
    "products_count",
    "batch_created_at",
    "next_email_at",
    "failure_reason",
  ].join(",");

  const lines = allRows.map((r) =>
    [
      r.shopifyCustomerGid,
      r.email,
      r.marketingConsentState,
      campaignStatusLabel(r.status),
      r.batchId,
      r.subjectFlowKey,
      r.productCount,
      r.batchCreatedAt,
      r.nextEmailAt,
      r.failureReason,
    ]
      .map(escapeCsvCell)
      .join(","),
  );

  return [header, ...lines].join("\n");
}
