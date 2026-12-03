/**
 * Scalable Mon/Thu app scheduler (Cloudflare Workers Free + Queues).
 *
 * - Tags due subscribers with xloxi-request in pages of 100 (Flow-aligned).
 * - Persists ScheduleRun cursor; resumes until the due audience is exhausted.
 * - Soft hourly/daily caps DEFER work — they never permanently exclude anyone.
 * - Continues via Cloudflare Queues (preferred) or authenticated HTTP fallback.
 * - Does not send email; Shopify Messaging + Flow Workflow B deliver.
 */
import type { AutomationSettings, ScheduleRun, Shop } from "@prisma/client";
import prisma from "../db.server";
import { scheduleBackground } from "../lib/execution-context.server";
import { logger } from "../lib/logging.server";
import { ScheduleRunStatus } from "../lib/prisma.server";
import { SCHEDULE_WEEKDAYS_UTC } from "./consent.server";
import {
  createWorkerId,
  DURABLE_LOCKS,
  emptyWorkerMetrics,
  finishWorkerHeartbeat,
  pulseWorkerHeartbeat,
  releaseDurableLock,
  startWorkerHeartbeat,
  tryDurableLock,
  type WorkerMetrics,
} from "./job-queue.server";
import {
  countDueSubscribers,
  countTaggedSince,
  encodeDueCursor,
  fetchDueSubscriberPage,
  SCHEDULE_PAGE_SIZE,
  scheduleDateUtc,
  type DueCursor,
  type DueSubscriberRow,
} from "./schedule-audience.server";
import {
  claimSmokeIdempotency,
  fetchSmokeAllowlistedSubscriber,
  isSmokeTestActive,
} from "./scheduler-smoke.server";
import { XLOXI_TAG_REQUEST } from "./flow-tags.server";
import { countActiveWebhookBacklog } from "./webhook-events.server";
import type { AdminGraphqlClient } from "../shopify/admin-graphql.server";

export const DEFAULT_INTERVAL_HOURS = 72;
export const SCHEDULER_TICK_MINUTES = 5;
/** Stay under Free Worker CPU budget while still paging 100 (I/O wait excluded). */
export const SCHEDULER_TICK_BUDGET_MS = 8_000;
/** Controlled tag concurrency prevents Shopify webhook bursts + DB pool saturation. */
export const SCHEDULER_TAG_CONCURRENCY = 3;
export const SCHEDULER_CHAIN_DELAY_MS = 1_500;
/** Cap delayed queue / HTTP resume (CF Queues max delay is 12h). */
export const SCHEDULER_MAX_CHAIN_WAIT_MS = 280_000;
export const SCHEDULER_SOFT_CAP_RESUME_MS = 60 * 60 * 1000;
/** Pause tagging when active PENDING/PROCESSING webhook backlog reaches this threshold. */
export const SCHEDULER_WEBHOOK_BACKPRESSURE_LIMIT = 120;
export const SCHEDULER_WEBHOOK_BACKPRESSURE_DELAY_MS = 15_000;

export type TagRequestFn = (row: DueSubscriberRow) => Promise<void>;

export type SchedulerShopResult = {
  shopId: string;
  shopDomain: string;
  scheduleRunId: string | null;
  scheduleDate: string | null;
  dueFound: number;
  reserved: number;
  skippedNoProducts: number;
  skippedIneligible: number;
  skippedActiveJob: number;
  skippedLimit: number;
  deferred: number;
  errors: number;
  hasMore: boolean;
  /** Delay before self-chain (soft-cap / rate-limit wait, capped for serverless). */
  continueDelayMs: number;
  status: string | null;
};

export type SchedulerRunResult = {
  locked: boolean;
  shops: SchedulerShopResult[];
  metrics: WorkerMetrics;
  workerId: string;
  continueUrls: string[];
};

/**
 * One idempotency key per subscriber per campaign slot (Mon/Thu 14:00 UTC).
 * Prevents duplicate tagging within the same campaign while allowing the next
 * Monday/Thursday slot to create a new request.
 */
export function buildScheduleIdempotencyKey(
  subscriberId: string,
  campaignAt: Date,
): string {
  const slot = new Date(
    Date.UTC(
      campaignAt.getUTCFullYear(),
      campaignAt.getUTCMonth(),
      campaignAt.getUTCDate(),
      14,
      0,
      0,
      0,
    ),
  );
  return `flow-request:${subscriberId}:campaign:${slot.toISOString()}`;
}

function intervalMs(intervalDays: number): number {
  return Math.max(intervalDays, 1) * 24 * 60 * 60 * 1000;
}

type ShopRow = Shop & { automationSettings: AutomationSettings | null };

async function listSchedulableShops(shopId?: string): Promise<ShopRow[]> {
  return prisma.shop.findMany({
    where: {
      ...(shopId ? { id: shopId } : {}),
      uninstalledAt: null,
      automationSettings: {
        is: {
          automationEnabled: true,
          appSchedulerEnabled: true,
        },
      },
    },
    include: { automationSettings: true },
  });
}

function isMonThuUtc(now: Date): boolean {
  return (SCHEDULE_WEEKDAYS_UTC as readonly number[]).includes(
    now.getUTCDay(),
  );
}

async function refreshRunCounters(run: ScheduleRun): Promise<ScheduleRun> {
  const dayStart = new Date(`${run.scheduleDate}T00:00:00.000Z`);
  const [processing, acknowledged, failed, deferred] = await Promise.all([
    prisma.emailJob.count({
      where: {
        shopId: run.shopId,
        flowStatus: { in: ["PENDING", "READY"] },
        createdAt: { gte: dayStart },
      },
    }),
    prisma.emailJob.count({
      where: {
        shopId: run.shopId,
        flowStatus: "ACKNOWLEDGED",
        acknowledgedAt: { gte: dayStart },
      },
    }),
    prisma.emailJob.count({
      where: {
        shopId: run.shopId,
        OR: [{ flowStatus: "FAILED" }, { status: "FAILED" }],
        createdAt: { gte: dayStart },
      },
    }),
    countDueSubscribers(run.shopId),
  ]);

  return prisma.scheduleRun.update({
    where: { id: run.id },
    data: { processing, acknowledged, failed, deferred },
  });
}

const WAVE_BASELINE_PREFIX = "wave_baseline:";

function parseWaveBaseline(lastError: string | null | undefined): number | null {
  if (!lastError?.startsWith(WAVE_BASELINE_PREFIX)) return null;
  const n = Number(lastError.slice(WAVE_BASELINE_PREFIX.length));
  return Number.isFinite(n) ? n : null;
}

async function resumeScheduleRun(
  existing: ScheduleRun,
  options: { now: Date; pageSize: number },
): Promise<ScheduleRun> {
  const eligibleTotal = await countDueSubscribers(
    existing.shopId,
    options.now,
  );

  if (
    existing.status === ScheduleRunStatus.DEFERRED &&
    existing.nextAttemptAt &&
    existing.nextAttemptAt > options.now
  ) {
    return existing;
  }

  const resumingSoftCap =
    existing.lastError === "soft_hourly_cap" ||
    existing.lastError === "shopify_rate_limited";
  const preservedWaveBaseline =
    parseWaveBaseline(existing.lastError) != null ? existing.lastError : null;

  return prisma.scheduleRun.update({
    where: { id: existing.id },
    data: {
      status: ScheduleRunStatus.RUNNING,
      eligibleTotal: Math.max(existing.eligibleTotal, eligibleTotal),
      pageSize: options.pageSize,
      attemptCount: { increment: 1 },
      startedAt: resumingSoftCap
        ? options.now
        : (existing.startedAt ?? options.now),
      nextAttemptAt: null,
      // Preserve wave baseline across soft-cap and backpressure resumes.
      lastError: resumingSoftCap
        ? `${WAVE_BASELINE_PREFIX}${existing.queued}`
        : preservedWaveBaseline,
      completedAt: null,
    },
  });
}

/** Incomplete Mon/Thu runs must resume even on Tue/Wed/Fri/Sat/Sun. */
async function findIncompleteScheduleRun(
  shopId: string,
): Promise<ScheduleRun | null> {
  return prisma.scheduleRun.findFirst({
    where: {
      shopId,
      status: {
        in: [ScheduleRunStatus.RUNNING, ScheduleRunStatus.DEFERRED],
      },
      // Smoke windows are one-shot and must never resume the normal audience.
      NOT: { scheduleDate: { startsWith: "smoke:" } },
    },
    orderBy: { scheduleDate: "desc" },
  });
}

async function openOrResumeScheduleRun(options: {
  shopId: string;
  now: Date;
  pageSize: number;
}): Promise<ScheduleRun> {
  const scheduleDate = scheduleDateUtc(options.now);
  const eligibleTotal = await countDueSubscribers(options.shopId, options.now);

  const existing = await prisma.scheduleRun.findUnique({
    where: {
      shopId_scheduleDate: {
        shopId: options.shopId,
        scheduleDate,
      },
    },
  });

  if (existing) {
    return resumeScheduleRun(existing, options);
  }

  return prisma.scheduleRun.create({
    data: {
      shopId: options.shopId,
      scheduleDate,
      status: ScheduleRunStatus.RUNNING,
      pageSize: options.pageSize,
      eligibleTotal,
      attemptCount: 1,
      startedAt: options.now,
      deferred: eligibleTotal,
    },
  });
}

function continueDelayUntil(
  nextAttemptAt: Date | null | undefined,
  now: Date,
): number {
  if (!nextAttemptAt || nextAttemptAt <= now) {
    return SCHEDULER_CHAIN_DELAY_MS;
  }
  return Math.min(
    Math.max(nextAttemptAt.getTime() - now.getTime(), SCHEDULER_CHAIN_DELAY_MS),
    SCHEDULER_MAX_CHAIN_WAIT_MS,
  );
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((r) => setTimeout(r, ms));
}

export async function tagDuePage(options: {
  rows: DueSubscriberRow[];
  tagRequest: TagRequestFn;
  budgetMs: number;
  concurrency?: number;
  onThrottle?: () => void;
}): Promise<{
  tagged: number;
  failed: number;
  lastSuccess: DueSubscriberRow | null;
  timedOut: boolean;
  throttled: boolean;
}> {
  const concurrency = Math.max(1, options.concurrency ?? SCHEDULER_TAG_CONCURRENCY);
  const started = Date.now();
  let tagged = 0;
  let failed = 0;
  let lastSuccess: DueSubscriberRow | null = null;
  let timedOut = false;
  let throttled = false;
  let backoffMs = 250;

  for (let i = 0; i < options.rows.length; i += concurrency) {
    if (Date.now() - started >= options.budgetMs) {
      timedOut = true;
      break;
    }
    const chunk = options.rows.slice(i, i + concurrency);
    const results = await Promise.allSettled(
      chunk.map(async (row) => {
        await options.tagRequest(row);
        return row;
      }),
    );

    for (const result of results) {
      if (result.status === "fulfilled") {
        tagged += 1;
        lastSuccess = result.value;
        backoffMs = 250;
      } else {
        failed += 1;
        const message =
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason ?? "");
        if (/throttl|429|rate.?limit/i.test(message)) {
          throttled = true;
          options.onThrottle?.();
          await sleep(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 8_000);
        }
      }
    }
  }

  return { tagged, failed, lastSuccess, timedOut, throttled };
}

async function softThrottleRemaining(options: {
  shopId: string;
  settings: AutomationSettings;
  now: Date;
  scheduleDate: string;
  alreadyQueuedThisRun: number;
  pageSize: number;
}): Promise<{ allowed: number; reason: string | null; resumeAfterMs: number }> {
  const dayRun = await prisma.scheduleRun.findUnique({
    where: {
      shopId_scheduleDate: {
        shopId: options.shopId,
        scheduleDate: options.scheduleDate,
      },
    },
    select: { queued: true, startedAt: true, lastError: true },
  });
  const dayQueued = dayRun?.queued ?? 0;
  const hourWindowStart = new Date(options.now.getTime() - 60 * 60 * 1000);
  const jobHourQueued = await countTaggedSince(options.shopId, hourWindowStart);

  // Tag-only / dry-run: count only this soft-cap wave (baseline set on resume).
  const waveBaseline = parseWaveBaseline(dayRun?.lastError);
  let runHourQueued = 0;
  if (waveBaseline != null) {
    runHourQueued = Math.max(0, dayQueued - waveBaseline);
  } else if (
    dayRun?.startedAt &&
    options.now.getTime() - dayRun.startedAt.getTime() <= 60 * 60 * 1000
  ) {
    runHourQueued = dayQueued;
  }
  const hourQueued = Math.max(jobHourQueued, runHourQueued);

  const hourLeft = Math.max(
    0,
    options.settings.maxEmailsPerHour - hourQueued - options.alreadyQueuedThisRun,
  );
  // Soft daily caps the wave size only — never a hard same-day ceiling.
  // Incomplete ScheduleRuns must finish Mon/Thu audiences the same calendar day.
  const dayWave = Math.max(1, options.settings.maxEmailsPerDay);
  const allowed = Math.min(options.pageSize, hourLeft, dayWave);
  if (allowed <= 0) {
    return {
      allowed: 0,
      reason: "soft_hourly_cap",
      resumeAfterMs: SCHEDULER_SOFT_CAP_RESUME_MS,
    };
  }
  return { allowed, reason: null, resumeAfterMs: 0 };
}

async function defaultTagRequest(
  client: AdminGraphqlClient,
  shopDomain: string,
  row: DueSubscriberRow,
): Promise<void> {
  const { tagsAdd } = await import("./customer-tags-metafields.server");
  await tagsAdd(client, shopDomain, row.shopifyCustomerGid, [XLOXI_TAG_REQUEST]);
}

async function scheduleSmokeAllowlistedOnly(options: {
  shop: ShopRow;
  now: Date;
  tagRequest?: TagRequestFn;
  budgetMs?: number;
  dryRun?: boolean;
  smoke: NonNullable<ReturnType<typeof isSmokeTestActive>>;
}): Promise<SchedulerShopResult> {
  const result: SchedulerShopResult = {
    shopId: options.shop.id,
    shopDomain: options.shop.shopDomain,
    scheduleRunId: null,
    scheduleDate: null,
    dueFound: 0,
    reserved: 0,
    skippedNoProducts: 0,
    skippedIneligible: 0,
    skippedActiveJob: 0,
    skippedLimit: 0,
    deferred: 0,
    errors: 0,
    hasMore: false,
    continueDelayMs: SCHEDULER_CHAIN_DELAY_MS,
    status: null,
  };

  const claimed = await claimSmokeIdempotency(options.smoke);
  if (!claimed) {
    logger.info("scheduler_smoke_skipped_already_ran", {
      shop: options.shop.shopDomain,
      key: options.smoke.idempotencyKey,
    });
    result.status = "SMOKE_IDEMPOTENT";
    return result;
  }

  const row = await fetchSmokeAllowlistedSubscriber({
    shopId: options.shop.id,
    email: options.smoke.email,
  });
  if (!row) {
    logger.warn("scheduler_smoke_subscriber_missing", {
      shop: options.shop.shopDomain,
    });
    result.skippedIneligible = 1;
    result.status = "SMOKE_NO_SUBSCRIBER";
    return result;
  }

  result.dueFound = 1;
  // Isolated smoke window — never shares Mon/Thu ScheduleRun cursors.
  const scheduleDate = `smoke:${scheduleDateUtc(options.now)}`;
  let run = await prisma.scheduleRun.upsert({
    where: {
      shopId_scheduleDate: {
        shopId: options.shop.id,
        scheduleDate,
      },
    },
    create: {
      shopId: options.shop.id,
      scheduleDate,
      status: ScheduleRunStatus.RUNNING,
      pageSize: 1,
      eligibleTotal: 1,
      attemptCount: 1,
      startedAt: options.now,
      deferred: 1,
    },
    update: {
      status: ScheduleRunStatus.RUNNING,
      pageSize: 1,
      eligibleTotal: 1,
      attemptCount: { increment: 1 },
      startedAt: options.now,
      completedAt: null,
      nextAttemptAt: null,
      lastError: null,
      deferred: 1,
    },
  });
  result.scheduleRunId = run.id;
  result.scheduleDate = run.scheduleDate;

  let tagRequest = options.tagRequest;
  if (!tagRequest) {
    if (options.dryRun) {
      tagRequest = async () => undefined;
    } else {
      const { getOfflineAdmin } = await import("../shopify/offline-admin.server");
      const { admin } = await getOfflineAdmin(options.shop.shopDomain);
      tagRequest = (r) =>
        defaultTagRequest(admin, options.shop.shopDomain, r);
    }
  }

  const tagged = await tagDuePage({
    rows: [row],
    tagRequest,
    budgetMs: options.budgetMs ?? SCHEDULER_TICK_BUDGET_MS,
    concurrency: 1,
  });
  result.reserved = tagged.tagged;
  result.errors += tagged.failed;

  run = await prisma.scheduleRun.update({
    where: { id: run.id },
    data: {
      status: ScheduleRunStatus.COMPLETED,
      queued: { increment: tagged.tagged },
      failed: { increment: tagged.failed },
      deferred: 0,
      cursorSubscriberId: row.id,
      cursorNextEmailAt: row.nextEmailAt
        ? row.nextEmailAt.toISOString()
        : "",
      completedAt: options.now,
      nextAttemptAt: null,
      lastError: tagged.tagged > 0 ? null : "smoke_tag_failed",
    },
  });
  result.status = run.status;
  result.hasMore = false;
  result.deferred = 0;

  logger.info("scheduler_smoke_complete", {
    shop: options.shop.shopDomain,
    scheduleRunId: run.id,
    tagged: tagged.tagged,
    failed: tagged.failed,
    subscriberId: row.id,
    smokeKey: options.smoke.idempotencyKey,
    expiresAt: options.smoke.expiresAt.toISOString(),
  });

  return result;
}

async function scheduleShop(options: {
  shop: ShopRow;
  now: Date;
  tagRequest?: TagRequestFn;
  budgetMs?: number;
  dryRun?: boolean;
  webhookBackpressureLimit?: number;
}): Promise<SchedulerShopResult> {
  const smoke = isSmokeTestActive(options.now);
  if (smoke) {
    logger.info("scheduler_smoke_active", {
      shop: options.shop.shopDomain,
      expiresAt: smoke.expiresAt.toISOString(),
      key: smoke.idempotencyKey,
    });
    return scheduleSmokeAllowlistedOnly({ ...options, smoke });
  }

  const settings = options.shop.automationSettings!;
  const pageSize = Math.min(
    SCHEDULE_PAGE_SIZE,
    Math.max(1, settings.maxEmailsPerRun ?? SCHEDULE_PAGE_SIZE),
  );
  const result: SchedulerShopResult = {
    shopId: options.shop.id,
    shopDomain: options.shop.shopDomain,
    scheduleRunId: null,
    scheduleDate: null,
    dueFound: 0,
    reserved: 0,
    skippedNoProducts: 0,
    skippedIneligible: 0,
    skippedActiveJob: 0,
    skippedLimit: 0,
    deferred: 0,
    errors: 0,
    hasMore: false,
    continueDelayMs: SCHEDULER_CHAIN_DELAY_MS,
    status: null,
  };

  let run: ScheduleRun;
  if (!isMonThuUtc(options.now)) {
    const incomplete = await findIncompleteScheduleRun(options.shop.id);
    if (!incomplete) {
      logger.info("scheduler_skipped_off_mon_thu", {
        shop: options.shop.shopDomain,
        weekday: options.now.getUTCDay(),
      });
      return result;
    }
    // Never resume an isolated smoke:* window from normal ticks.
    if (incomplete.scheduleDate.startsWith("smoke:")) {
      logger.info("scheduler_skipped_off_mon_thu", {
        shop: options.shop.shopDomain,
        weekday: options.now.getUTCDay(),
        ignoredSmokeRun: incomplete.scheduleDate,
      });
      return result;
    }
    logger.info("scheduler_resume_off_schedule_day", {
      shop: options.shop.shopDomain,
      scheduleDate: incomplete.scheduleDate,
      status: incomplete.status,
      weekday: options.now.getUTCDay(),
    });
    run = await resumeScheduleRun(incomplete, {
      now: options.now,
      pageSize,
    });
  } else {
    run = await openOrResumeScheduleRun({
      shopId: options.shop.id,
      now: options.now,
      pageSize,
    });
  }
  result.scheduleRunId = run.id;
  result.scheduleDate = run.scheduleDate;
  result.dueFound = run.eligibleTotal;

  if (
    run.status === ScheduleRunStatus.DEFERRED &&
    run.nextAttemptAt &&
    run.nextAttemptAt > options.now
  ) {
    result.hasMore = true;
    result.deferred = run.deferred;
    result.status = run.status;
    result.skippedLimit = run.deferred;
    result.continueDelayMs = continueDelayUntil(run.nextAttemptAt, options.now);
    return result;
  }

  const dueBeforePage = await countDueSubscribers(
    options.shop.id,
    options.now,
  );
  if (dueBeforePage === 0) {
    run = await refreshRunCounters(run);
    run = await prisma.scheduleRun.update({
      where: { id: run.id },
      data: {
        status: ScheduleRunStatus.COMPLETED,
        deferred: 0,
        completedAt: options.now,
        nextAttemptAt: null,
        lastError: null,
      },
    });
    result.hasMore = false;
    result.deferred = 0;
    result.status = run.status;
    return result;
  }

  // Webhook queue backpressure: pause next 100-tag wave while consumer drains backlog.
  const applyBackpressure =
    !options.dryRun || options.webhookBackpressureLimit != null;
  if (applyBackpressure) {
    const bpLimit =
      options.webhookBackpressureLimit ?? SCHEDULER_WEBHOOK_BACKPRESSURE_LIMIT;
    const activeWebhooks = await countActiveWebhookBacklog(
      options.shop.id,
      options.now,
    );
    if (activeWebhooks >= bpLimit) {
      const nextAttemptAt = new Date(
        options.now.getTime() + SCHEDULER_WEBHOOK_BACKPRESSURE_DELAY_MS,
      );
      const preservedBaseline =
        parseWaveBaseline(run.lastError) != null ? run.lastError : "webhook_backpressure";
      run = await prisma.scheduleRun.update({
        where: { id: run.id },
        data: {
          status: ScheduleRunStatus.DEFERRED,
          nextAttemptAt,
          lastError: preservedBaseline,
          deferred: dueBeforePage,
        },
      });
      result.hasMore = true;
      result.deferred = run.deferred;
      result.skippedLimit = run.deferred;
      result.status = run.status;
      result.continueDelayMs = continueDelayUntil(nextAttemptAt, options.now);
      logger.info("scheduler_webhook_backpressure_deferred", {
        shop: options.shop.shopDomain,
        activeWebhooks,
        limit: bpLimit,
        nextAttemptAt: nextAttemptAt.toISOString(),
      });
      return result;
    }
  }

  const throttle = await softThrottleRemaining({
    shopId: options.shop.id,
    settings,
    now: options.now,
    scheduleDate: run.scheduleDate,
    alreadyQueuedThisRun: 0,
    pageSize,
  });
  if (throttle.allowed <= 0) {
    const resumeMs = throttle.resumeAfterMs || SCHEDULER_SOFT_CAP_RESUME_MS;
    const nextAttemptAt = new Date(options.now.getTime() + resumeMs);
    run = await prisma.scheduleRun.update({
      where: { id: run.id },
      data: {
        status: ScheduleRunStatus.DEFERRED,
        nextAttemptAt,
        lastError: throttle.reason,
        deferred: dueBeforePage,
      },
    });
    result.hasMore = true;
    result.deferred = run.deferred;
    result.skippedLimit = run.deferred;
    result.status = run.status;
    result.continueDelayMs = continueDelayUntil(nextAttemptAt, options.now);
    logger.info("scheduler_soft_cap_deferred", {
      shop: options.shop.shopDomain,
      reason: throttle.reason,
      nextAttemptAt: nextAttemptAt.toISOString(),
    });
    return result;
  }

  const cursor: DueCursor | null =
    run.cursorSubscriberId != null
      ? {
          id: run.cursorSubscriberId,
          nextEmailAt: run.cursorNextEmailAt
            ? new Date(run.cursorNextEmailAt)
            : null,
        }
      : null;

  const page = await fetchDueSubscriberPage({
    shopId: options.shop.id,
    now: options.now,
    pageSize: Math.min(pageSize, throttle.allowed),
    cursor,
  });

  if (page.length === 0) {
    run = await refreshRunCounters(run);
    run = await prisma.scheduleRun.update({
      where: { id: run.id },
      data: {
        status: ScheduleRunStatus.COMPLETED,
        deferred: 0,
        completedAt: options.now,
        nextAttemptAt: null,
        lastError: null,
      },
    });
    result.status = run.status;
    result.deferred = 0;
    return result;
  }

  let tagRequest = options.tagRequest;
  if (!tagRequest) {
    if (options.dryRun) {
      tagRequest = async () => undefined;
    } else {
      const { getOfflineAdmin } = await import("../shopify/offline-admin.server");
      const { admin } = await getOfflineAdmin(options.shop.shopDomain);
      tagRequest = (row) =>
        defaultTagRequest(admin, options.shop.shopDomain, row);
    }
  }

  const tagged = await tagDuePage({
    rows: page,
    tagRequest,
    budgetMs: options.budgetMs ?? SCHEDULER_TICK_BUDGET_MS,
    concurrency: SCHEDULER_TAG_CONCURRENCY,
  });

  result.reserved = tagged.tagged;
  result.errors += tagged.failed;

  const last = tagged.lastSuccess ?? page[page.length - 1]!;
  const encoded = encodeDueCursor(last);
  const dueRemaining = await countDueSubscribers(options.shop.id, options.now);
  const finishedPage =
    !tagged.timedOut && page.length < Math.min(pageSize, throttle.allowed);
  const hasMore = dueRemaining > 0 && !finishedPage;

  let status: ScheduleRun["status"] = ScheduleRunStatus.RUNNING;
  let nextAttemptAt: Date | null = null;
  // Keep soft-cap wave baseline across chained pages in the same hour window.
  let lastError: string | null =
    parseWaveBaseline(run.lastError) != null ? run.lastError : null;

  if (dueRemaining === 0) {
    status = ScheduleRunStatus.COMPLETED;
    lastError = null;
  } else if (tagged.throttled) {
    status = ScheduleRunStatus.DEFERRED;
    nextAttemptAt = new Date(
      options.now.getTime() + SCHEDULER_SOFT_CAP_RESUME_MS,
    );
    lastError = "shopify_rate_limited";
  } else if (hasMore) {
    status = ScheduleRunStatus.RUNNING;
    nextAttemptAt = new Date(options.now.getTime() + SCHEDULER_CHAIN_DELAY_MS);
  }

  run = await prisma.scheduleRun.update({
    where: { id: run.id },
    data: {
      status,
      cursorSubscriberId: encoded.id,
      cursorNextEmailAt: encoded.nextEmailAt
        ? encoded.nextEmailAt.toISOString()
        : "",
      queued: { increment: tagged.tagged },
      failed: { increment: tagged.failed },
      deferred: dueRemaining,
      eligibleTotal: Math.max(run.eligibleTotal, run.queued + tagged.tagged + dueRemaining),
      nextAttemptAt,
      lastError,
      completedAt: status === ScheduleRunStatus.COMPLETED ? options.now : null,
    },
  });
  run = await refreshRunCounters(run);

  result.hasMore = dueRemaining > 0;
  result.deferred = dueRemaining;
  result.skippedLimit = dueRemaining;
  result.status = run.status;
  result.continueDelayMs = continueDelayUntil(run.nextAttemptAt, options.now);

  logger.info("scheduler_page_complete", {
    shop: options.shop.shopDomain,
    scheduleRunId: run.id,
    tagged: tagged.tagged,
    failed: tagged.failed,
    dueRemaining,
    status: run.status,
    timedOut: tagged.timedOut,
  });

  return result;
}

function jobsAuthHeaders(): HeadersInit {
  const secret =
    process.env.JOBS_SHARED_SECRET?.trim() ||
    process.env.CRON_SECRET?.trim() ||
    "";
  return secret
    ? {
        Authorization: `Bearer ${secret}`,
        "x-jobs-secret": secret,
        "x-xloxi-schedule-continue": "1",
      }
    : { "x-xloxi-schedule-continue": "1" };
}

/**
 * HTTP fallback continuation (manual /api/jobs/scheduler).
 * Prefer Cloudflare Queues via `enqueueContinuation` on Workers.
 */
export function chainSchedulerContinuation(
  requestUrl: string,
  continueUrls: string[],
  delayMs: number = SCHEDULER_CHAIN_DELAY_MS,
): void {
  const waitMs = Math.min(
    Math.max(delayMs, 0),
    SCHEDULER_MAX_CHAIN_WAIT_MS,
  );
  for (const pathOrAbsolute of continueUrls) {
    const target = new URL(pathOrAbsolute, requestUrl);
    scheduleBackground(
      (async () => {
        await sleep(waitMs);
        try {
          await fetch(target, {
            method: "POST",
            headers: jobsAuthHeaders(),
          });
        } catch (error) {
          logger.warn("scheduler_chain_failed", {
            name: error instanceof Error ? error.name : "unknown",
          });
        }
      })(),
    );
  }
}

export function schedulerLockIdForShop(shopId: string): string {
  return `${DURABLE_LOCKS.scheduler}:${shopId}`;
}

export async function runEmailScheduler(options?: {
  now?: Date;
  shopId?: string;
  workerId?: string;
  tagRequest?: TagRequestFn;
  budgetMs?: number;
  dryRun?: boolean;
  requestUrl?: string;
  webhookBackpressureLimit?: number;
  /** Cloudflare Queues durable continuation (preferred over HTTP self-chain). */
  enqueueContinuation?: (delayMs: number) => Promise<void>;
}): Promise<SchedulerRunResult> {
  const workerId = options?.workerId ?? createWorkerId("scheduler");
  const now = options?.now ?? new Date();
  const metrics = emptyWorkerMetrics();

  const heartbeatId = await startWorkerHeartbeat({
    workerId,
    workerType: "scheduler",
    metrics,
  });

  const shops: SchedulerShopResult[] = [];
  const continueUrls: string[] = [];
  let continueDelayMs = SCHEDULER_CHAIN_DELAY_MS;
  let anyLocked = false;

  try {
    const targets = await listSchedulableShops(options?.shopId);
    for (const shop of targets) {
      const lockId = schedulerLockIdForShop(shop.id);
      const locked = await tryDurableLock({
        lockId,
        owner: workerId,
        ttlMs: 4 * 60 * 1000,
      });
      if (!locked) {
        logger.warn("scheduler_overlap_skipped", {
          workerId,
          shop: shop.shopDomain,
        });
        continue;
      }
      anyLocked = true;
      try {
        // Reconcile aged READY batches AND live-window stuck xloxi-request tags safely.
        if (!options?.dryRun && shop.automationSettings?.automationEnabled) {
          try {
            const { getOfflineAdmin } = await import(
              "../shopify/offline-admin.server"
            );
            const { recoverStuckReadyBatches } = await import(
              "./stuck-ready-recovery.server"
            );
            const { reconcileStuckRequestSubscribers } = await import(
              "./stuck-request-recovery.server"
            );
            const { admin } = await getOfflineAdmin(shop.shopDomain);
            await recoverStuckReadyBatches({
              client: admin,
              shopDomain: shop.shopDomain,
              shopId: shop.id,
              intervalDays: shop.automationSettings.intervalDays ?? 3,
              now,
              limit: 10,
            });
            await reconcileStuckRequestSubscribers({
              client: admin,
              shopDomain: shop.shopDomain,
              shopId: shop.id,
              intervalDays: shop.automationSettings.intervalDays ?? 3,
              productsPerEmail: shop.automationSettings.productsPerEmail ?? 4,
              inStockOnly: shop.automationSettings.inStockOnly !== false,
              automationEnabled: shop.automationSettings.automationEnabled,
              testMode: shop.automationSettings.testMode !== false,
              now,
              limit: 10,
              merchantApprovedRecovery: false,
            });
          } catch (error) {
            logger.warn("stuck_ready_recovery_tick_failed", {
              shop: shop.shopDomain,
              name: error instanceof Error ? error.name : "unknown",
            });
          }
        }

        const shopResult = await scheduleShop({
          shop,
          now,
          tagRequest: options?.tagRequest,
          budgetMs: options?.budgetMs,
          dryRun: options?.dryRun,
          webhookBackpressureLimit: options?.webhookBackpressureLimit,
        });
        shops.push(shopResult);
        metrics.processed += shopResult.dueFound;
        metrics.accepted += shopResult.reserved;
        metrics.skipped +=
          shopResult.skippedNoProducts +
          shopResult.skippedIneligible +
          shopResult.skippedActiveJob +
          shopResult.skippedLimit;
        metrics.errors += shopResult.errors;
        if (shopResult.hasMore) {
          continueUrls.push("/api/jobs/scheduler");
          continueDelayMs = Math.max(
            continueDelayMs,
            shopResult.continueDelayMs,
          );
        }
        await pulseWorkerHeartbeat(heartbeatId, metrics);
      } finally {
        await releaseDurableLock({ lockId, owner: workerId });
      }
    }

    // No eligible shops is still a successful tick (not an overlap).
    if (targets.length === 0) anyLocked = true;

    await finishWorkerHeartbeat(heartbeatId, metrics, "succeeded");
    logger.info("scheduler_run_complete", {
      workerId,
      shopCount: shops.length,
      tagged: metrics.accepted,
      continue: continueUrls.length > 0,
      continueDelayMs,
      mode: "flow_request_tags_cursor",
    });

    if (continueUrls.length > 0 && !options?.dryRun) {
      if (options?.enqueueContinuation) {
        scheduleBackground(
          options.enqueueContinuation(continueDelayMs).catch((error) => {
            logger.warn("scheduler_queue_continue_failed", {
              name: error instanceof Error ? error.name : "unknown",
            });
          }),
        );
      } else if (options?.requestUrl) {
        chainSchedulerContinuation(
          options.requestUrl,
          continueUrls,
          continueDelayMs,
        );
      }
    }
  } catch (error) {
    metrics.errors += 1;
    const message = error instanceof Error ? error.message : "scheduler_failed";
    await finishWorkerHeartbeat(heartbeatId, metrics, "failed", message);
    logger.error("scheduler_run_failed", {
      workerId,
      name: error instanceof Error ? error.name : "unknown",
    });
    throw error;
  }

  if (!anyLocked) {
    logger.warn("scheduler_overlap_skipped", { workerId });
    return { locked: false, shops: [], metrics, workerId, continueUrls: [] };
  }

  return { locked: true, shops, metrics, workerId, continueUrls };
}

export { intervalMs, SCHEDULE_PAGE_SIZE };
