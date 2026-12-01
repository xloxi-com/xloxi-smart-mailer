/**
 * Read-only upcoming Mon/Thu campaign forecast.
 * Uses the same due rules as schedule-audience / production scheduler,
 * evaluated at the campaign slot (not "due right now").
 * Never mutates subscribers, jobs, schedules, or history.
 */
import type { MarketingConsentState, Prisma } from "@prisma/client";
import prisma from "../db.server";
import { MarketingConsentState as Consent } from "../lib/prisma.server";
import { nextScheduledSlot, SCHEDULE_HOUR_UTC } from "./consent.server";
import { countDueSubscribers } from "./schedule-audience.server";

export const SRI_LANKA_TIMEZONE = "Asia/Colombo";
export const UPCOMING_CAMPAIGN_PAGE_SIZE = 25;

export type ExclusionReason =
  | "not_subscribed"
  | "suppressed"
  | "paused"
  | "ineligible"
  | "pending_batch"
  | "not_due_yet";

export type UpcomingCampaignStatus = "scheduled" | "not_scheduled";

export type UpcomingCampaignRow = {
  id: string;
  shopifyCustomerGid: string;
  /** Display label — app does not store customer first/last name. */
  customerName: string;
  email: string;
  marketingConsentState: MarketingConsentState;
  lastEmailAt: string | null;
  nextEmailAt: string | null;
  status: UpcomingCampaignStatus;
  exclusionReason: ExclusionReason | null;
};

export type UpcomingCampaignSummary = {
  campaignAt: string;
  campaignAtUtcLabel: string;
  campaignAtSriLanka: string;
  campaignAtStore: string;
  storeTimezone: string;
  sriLankaTimezone: string;
  totalSubscribers: number;
  totalEligibleSubscribers: number;
  subscribersDue: number;
  expectedEmailCount: number;
  pendingBatchCount: number;
  excludedCount: number;
  exclusions: Record<ExclusionReason, number>;
  forecastAsOf: string;
  readOnly: true;
};

/**
 * Next Mon/Thu 14:00 UTC strictly after `now`.
 */
export function resolveNextCampaignAt(now: Date = new Date()): Date {
  return nextScheduledSlot({
    after: now,
    hourUtc: SCHEDULE_HOUR_UTC,
    minuteUtc: 0,
  });
}

export function formatInTimeZone(
  date: Date,
  timeZone: string,
  options?: Intl.DateTimeFormatOptions,
): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      dateStyle: "medium",
      timeStyle: "short",
      ...options,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function customerDisplayName(email: string): string {
  const local = email.split("@")[0]?.trim() ?? "";
  if (!local) return "—";
  return local;
}

/**
 * Priority-ordered exclusion reason for a subscriber at campaign time.
 * Returns null when the subscriber is scheduled (due) for that slot.
 */
export function classifyUpcomingExclusion(input: {
  marketingConsentState: MarketingConsentState | string;
  isSuppressed: boolean;
  paused: boolean;
  eligible: boolean;
  pendingBatchId: string | null;
  nextEmailAt: Date | null;
  campaignAt: Date;
}): ExclusionReason | null {
  if (input.marketingConsentState !== Consent.SUBSCRIBED) {
    return "not_subscribed";
  }
  if (input.isSuppressed) return "suppressed";
  if (input.paused) return "paused";
  if (!input.eligible) return "ineligible";
  if (input.pendingBatchId) return "pending_batch";
  if (input.nextEmailAt != null && input.nextEmailAt.getTime() > input.campaignAt.getTime()) {
    return "not_due_yet";
  }
  return null;
}

export function isScheduledForCampaign(input: {
  marketingConsentState: MarketingConsentState | string;
  isSuppressed: boolean;
  paused: boolean;
  eligible: boolean;
  pendingBatchId: string | null;
  nextEmailAt: Date | null;
  campaignAt: Date;
}): boolean {
  return classifyUpcomingExclusion(input) === null;
}

function exclusionLabel(reason: ExclusionReason): string {
  switch (reason) {
    case "not_subscribed":
      return "Not subscribed / invalid consent";
    case "suppressed":
      return "Suppressed";
    case "paused":
      return "Paused";
    case "ineligible":
      return "Ineligible";
    case "pending_batch":
      return "Unresolved pending batch";
    case "not_due_yet":
      return "Next email after campaign";
    default:
      return reason;
  }
}

export function exclusionReasonLabel(reason: ExclusionReason | null): string {
  if (!reason) return "";
  return exclusionLabel(reason);
}

type CountRow = {
  total_subscribers: number;
  total_eligible: number;
  pending_batches: number;
  excl_not_subscribed: number;
  excl_suppressed: number;
  excl_paused: number;
  excl_ineligible: number;
  excl_pending_batch: number;
  excl_not_due_yet: number;
};

function n(value: number | bigint | null | undefined): number {
  if (value == null) return 0;
  return typeof value === "bigint" ? Number(value) : value;
}

export async function getUpcomingCampaignSummary(options: {
  shopId: string;
  now?: Date;
  storeTimezone?: string;
}): Promise<UpcomingCampaignSummary> {
  const now = options.now ?? new Date();
  const campaignAt = resolveNextCampaignAt(now);
  const storeTimezone = options.storeTimezone || "UTC";

  const [counts, subscribersDue] = await Promise.all([
    prisma.$queryRaw<CountRow[]>`
      SELECT
        (SELECT COUNT(*)::int FROM "Subscriber"
          WHERE "shopId" = ${options.shopId} AND "deletedAt" IS NULL
        ) AS total_subscribers,
        (SELECT COUNT(*)::int FROM "Subscriber"
          WHERE "shopId" = ${options.shopId}
            AND "deletedAt" IS NULL
            AND eligible = true
            AND "isSuppressed" = false
            AND paused = false
            AND "marketingConsentState" = 'SUBSCRIBED'
        ) AS total_eligible,
        (SELECT COUNT(*)::int FROM "EmailJob"
          WHERE "shopId" = ${options.shopId}
            AND "flowStatus" IN ('PENDING', 'READY')
        ) AS pending_batches,
        (SELECT COUNT(*)::int FROM "Subscriber"
          WHERE "shopId" = ${options.shopId}
            AND "deletedAt" IS NULL
            AND "marketingConsentState" <> 'SUBSCRIBED'
        ) AS excl_not_subscribed,
        (SELECT COUNT(*)::int FROM "Subscriber"
          WHERE "shopId" = ${options.shopId}
            AND "deletedAt" IS NULL
            AND "marketingConsentState" = 'SUBSCRIBED'
            AND "isSuppressed" = true
        ) AS excl_suppressed,
        (SELECT COUNT(*)::int FROM "Subscriber"
          WHERE "shopId" = ${options.shopId}
            AND "deletedAt" IS NULL
            AND "marketingConsentState" = 'SUBSCRIBED'
            AND "isSuppressed" = false
            AND paused = true
        ) AS excl_paused,
        (SELECT COUNT(*)::int FROM "Subscriber"
          WHERE "shopId" = ${options.shopId}
            AND "deletedAt" IS NULL
            AND "marketingConsentState" = 'SUBSCRIBED'
            AND "isSuppressed" = false
            AND paused = false
            AND eligible = false
        ) AS excl_ineligible,
        (SELECT COUNT(*)::int FROM "Subscriber"
          WHERE "shopId" = ${options.shopId}
            AND "deletedAt" IS NULL
            AND "marketingConsentState" = 'SUBSCRIBED'
            AND "isSuppressed" = false
            AND paused = false
            AND eligible = true
            AND "pendingBatchId" IS NOT NULL
        ) AS excl_pending_batch,
        (SELECT COUNT(*)::int FROM "Subscriber"
          WHERE "shopId" = ${options.shopId}
            AND "deletedAt" IS NULL
            AND "marketingConsentState" = 'SUBSCRIBED'
            AND "isSuppressed" = false
            AND paused = false
            AND eligible = true
            AND "pendingBatchId" IS NULL
            AND "nextEmailAt" IS NOT NULL
            AND "nextEmailAt" > ${campaignAt}
        ) AS excl_not_due_yet
    `,
    countDueSubscribers(options.shopId, campaignAt),
  ]);

  const row = counts[0];
  const exclusions: Record<ExclusionReason, number> = {
    not_subscribed: n(row?.excl_not_subscribed),
    suppressed: n(row?.excl_suppressed),
    paused: n(row?.excl_paused),
    ineligible: n(row?.excl_ineligible),
    pending_batch: n(row?.excl_pending_batch),
    not_due_yet: n(row?.excl_not_due_yet),
  };
  const excludedCount = Object.values(exclusions).reduce((a, b) => a + b, 0);

  return {
    campaignAt: campaignAt.toISOString(),
    campaignAtUtcLabel: `${campaignAt.toISOString().replace(".000Z", "Z")} (UTC)`,
    campaignAtSriLanka: formatInTimeZone(campaignAt, SRI_LANKA_TIMEZONE),
    campaignAtStore: formatInTimeZone(campaignAt, storeTimezone),
    storeTimezone,
    sriLankaTimezone: SRI_LANKA_TIMEZONE,
    totalSubscribers: n(row?.total_subscribers),
    totalEligibleSubscribers: n(row?.total_eligible),
    subscribersDue,
    expectedEmailCount: subscribersDue,
    pendingBatchCount: n(row?.pending_batches),
    excludedCount,
    exclusions,
    forecastAsOf: campaignAt.toISOString(),
    readOnly: true,
  };
}

function audienceWhere(options: {
  shopId: string;
  campaignAt: Date;
  q?: string | null;
  status?: UpcomingCampaignStatus | "all" | null;
}): Prisma.SubscriberWhereInput {
  const base: Prisma.SubscriberWhereInput = {
    shopId: options.shopId,
    deletedAt: null,
  };

  if (options.q) {
    const q = options.q.trim().toLowerCase();
    base.OR = [
      { emailNormalized: { contains: q } },
      { email: { contains: q } },
      { shopifyCustomerGid: { contains: q } },
    ];
  }

  const scheduled: Prisma.SubscriberWhereInput = {
    eligible: true,
    isSuppressed: false,
    paused: false,
    marketingConsentState: Consent.SUBSCRIBED,
    pendingBatchId: null,
    OR: [{ nextEmailAt: null }, { nextEmailAt: { lte: options.campaignAt } }],
  };

  if (options.status === "scheduled") {
    return { AND: [base, scheduled] };
  }

  if (options.status === "not_scheduled") {
    return {
      AND: [
        base,
        {
          NOT: scheduled,
        },
      ],
    };
  }

  return base;
}

export async function listUpcomingCampaignAudience(options: {
  shopId: string;
  campaignAt: Date;
  q?: string | null;
  status?: UpcomingCampaignStatus | "all" | null;
  page?: number;
  pageSize?: number;
}): Promise<{
  total: number;
  page: number;
  pageSize: number;
  rows: UpcomingCampaignRow[];
}> {
  const page = Math.max(options.page ?? 1, 1);
  const pageSize = Math.min(
    Math.max(options.pageSize ?? UPCOMING_CAMPAIGN_PAGE_SIZE, 1),
    100,
  );
  const status = options.status ?? "scheduled";
  const where = audienceWhere({
    shopId: options.shopId,
    campaignAt: options.campaignAt,
    q: options.q,
    status,
  });

  const [total, rows] = await Promise.all([
    prisma.subscriber.count({ where }),
    prisma.subscriber.findMany({
      where,
      orderBy: [{ nextEmailAt: "asc" }, { emailNormalized: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        shopifyCustomerGid: true,
        email: true,
        emailNormalized: true,
        marketingConsentState: true,
        isSuppressed: true,
        paused: true,
        eligible: true,
        pendingBatchId: true,
        nextEmailAt: true,
        lastSuccessfulEmailAt: true,
      },
    }),
  ]);

  return {
    total,
    page,
    pageSize,
    rows: rows.map((row) => {
      const exclusionReason = classifyUpcomingExclusion({
        marketingConsentState: row.marketingConsentState,
        isSuppressed: row.isSuppressed,
        paused: row.paused,
        eligible: row.eligible,
        pendingBatchId: row.pendingBatchId,
        nextEmailAt: row.nextEmailAt,
        campaignAt: options.campaignAt,
      });
      return {
        id: row.id,
        shopifyCustomerGid: row.shopifyCustomerGid,
        customerName: customerDisplayName(row.emailNormalized || row.email),
        email: row.emailNormalized || row.email,
        marketingConsentState: row.marketingConsentState,
        lastEmailAt: row.lastSuccessfulEmailAt?.toISOString() ?? null,
        nextEmailAt: row.nextEmailAt?.toISOString() ?? null,
        status: exclusionReason ? "not_scheduled" : "scheduled",
        exclusionReason,
      };
    }),
  };
}

export async function exportUpcomingCampaignCsv(options: {
  shopId: string;
  campaignAt: Date;
  q?: string | null;
}): Promise<string> {
  const where = audienceWhere({
    shopId: options.shopId,
    campaignAt: options.campaignAt,
    q: options.q,
    status: "scheduled",
  });

  const rows = await prisma.subscriber.findMany({
    where,
    orderBy: [{ nextEmailAt: "asc" }, { emailNormalized: "asc" }],
    select: {
      shopifyCustomerGid: true,
      email: true,
      emailNormalized: true,
      marketingConsentState: true,
      nextEmailAt: true,
      lastSuccessfulEmailAt: true,
      isSuppressed: true,
      paused: true,
      eligible: true,
      pendingBatchId: true,
    },
  });

  const header = [
    "customer_name",
    "email",
    "shopify_customer_gid",
    "marketing_consent",
    "last_email_at",
    "next_email_at",
    "status",
    "exclusion_reason",
    "campaign_at_utc",
  ].join(",");

  const escape = (value: string) => {
    if (/[",\n\r]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
    return value;
  };

  const lines = rows.map((row) => {
    const exclusionReason = classifyUpcomingExclusion({
      marketingConsentState: row.marketingConsentState,
      isSuppressed: row.isSuppressed,
      paused: row.paused,
      eligible: row.eligible,
      pendingBatchId: row.pendingBatchId,
      nextEmailAt: row.nextEmailAt,
      campaignAt: options.campaignAt,
    });
    const email = row.emailNormalized || row.email;
    return [
      escape(customerDisplayName(email)),
      escape(email),
      escape(row.shopifyCustomerGid),
      escape(row.marketingConsentState),
      escape(row.lastSuccessfulEmailAt?.toISOString() ?? ""),
      escape(row.nextEmailAt?.toISOString() ?? ""),
      escape(exclusionReason ? "not_scheduled" : "scheduled"),
      escape(exclusionReason ?? ""),
      escape(options.campaignAt.toISOString()),
    ].join(",");
  });

  return [header, ...lines].join("\n");
}
