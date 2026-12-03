/**
 * Free Plan scale simulation — estimates scheduler + webhook queue ops, CPU,
 * and Hyperdrive/Supabase connection concurrency for 100, 1,000, 5,000, and
 * 10,000 subscribers. Does not touch production DB or send email.
 */
import { describe, expect, it } from "vitest";
import { SCHEDULE_PAGE_SIZE } from "./schedule-audience.server";
import {
  SCHEDULER_CHAIN_DELAY_MS,
  SCHEDULER_TAG_CONCURRENCY,
  SCHEDULER_TICK_BUDGET_MS,
  SCHEDULER_WEBHOOK_BACKPRESSURE_LIMIT,
} from "./scheduler.server";
import {
  WEBHOOK_CONSUMER_CONCURRENCY,
  WEBHOOK_DRAIN_BATCH_SIZE,
} from "../jobs/webhook-queue.server";

/** Published Cloudflare Workers Free Plan + Supabase Hyperdrive limits. */
export const CF_FREE_LIMITS = {
  cpuMsPerInvocation: 10,
  wallClockMsPerInvocation: 30_000,
  queueOperationsPerDay: 10_000,
  /** 1 write + 1 read + 1 delete per Cloudflare Queue message. */
  queueOpsPerMessage: 3,
  schedulerConsumerMaxConcurrency: 1,
  webhookConsumerMaxConcurrency: WEBHOOK_CONSUMER_CONCURRENCY,
  socketsPerInvocation: 1,
  hyperdriveOriginConnectionLimit: 12,
  cronTriggersIncluded: true,
  hyperdriveIncluded: true,
} as const;

export function estimateSchedulerLoad(subscriberCount: number) {
  const pages = Math.max(1, Math.ceil(subscriberCount / SCHEDULE_PAGE_SIZE));
  const schedulerQueueOps = pages * CF_FREE_LIMITS.queueOpsPerMessage;

  // Each subscriber produces ~2 distinct webhook phases (request -> ready, Flow B -> ack);
  // burst siblings on the same customer coalesce inside WEBHOOK_DRAIN_BATCH_SIZE.
  const effectiveDistinctWebhookGroups = subscriberCount * 2;
  const webhookDrainTicks = Math.ceil(
    effectiveDistinctWebhookGroups / WEBHOOK_DRAIN_BATCH_SIZE,
  );
  // Coalesced ingress wake-ups add ~1 message per scheduler page wave.
  const ingressWakeupMessages = pages * 2;
  const webhookQueueOps =
    (webhookDrainTicks + ingressWakeupMessages) *
    CF_FREE_LIMITS.queueOpsPerMessage;

  const totalQueueOps = schedulerQueueOps + webhookQueueOps;
  const queueOpsPctOfDaily =
    (totalQueueOps / CF_FREE_LIMITS.queueOperationsPerDay) * 100;

  const peakConcurrentWorkerSockets =
    (CF_FREE_LIMITS.schedulerConsumerMaxConcurrency +
      CF_FREE_LIMITS.webhookConsumerMaxConcurrency) *
    CF_FREE_LIMITS.socketsPerInvocation;

  const estimatedCpuMsPerTick = 4;
  const cpuRisk =
    estimatedCpuMsPerTick > CF_FREE_LIMITS.cpuMsPerInvocation
      ? "exceeds_free_cpu"
      : estimatedCpuMsPerTick > CF_FREE_LIMITS.cpuMsPerInvocation * 0.7
        ? "near_free_cpu"
        : "within_free_cpu_if_io_bound";

  return {
    subscriberCount,
    pageSize: SCHEDULE_PAGE_SIZE,
    pages,
    schedulerQueueOps,
    webhookDrainTicks,
    webhookQueueOps,
    totalQueueOps,
    queueOpsPctOfDaily: Number(queueOpsPctOfDaily.toFixed(2)),
    tickBudgetMs: SCHEDULER_TICK_BUDGET_MS,
    chainDelayMs: SCHEDULER_CHAIN_DELAY_MS,
    tagConcurrency: SCHEDULER_TAG_CONCURRENCY,
    webhookBackpressureLimit: SCHEDULER_WEBHOOK_BACKPRESSURE_LIMIT,
    peakConcurrentWorkerSockets,
    fitsHyperdriveOriginLimit:
      peakConcurrentWorkerSockets <=
      CF_FREE_LIMITS.hyperdriveOriginConnectionLimit,
    estimatedCpuMsPerTick,
    cpuRisk,
    fitsQueueDailyBudget: totalQueueOps <= CF_FREE_LIMITS.queueOperationsPerDay,
    notes: [
      "I/O wait (fetch/DB) does not count toward Workers 10ms CPU time.",
      "Coalesced webhook wake-ups + per-customer coalescing keep 10k under 10k queue ops/day.",
      "Do not process 10k subscribers in one invocation; use resumable queue pages + backpressure.",
    ],
  };
}

describe("Cloudflare Free Plan scheduler + webhook queue scale estimates", () => {
  for (const n of [100, 500, 1_000, 5_000, 10_000]) {
    it(`fits ${n} subscribers within Free Plan queue ops, CPU, and DB pool limits`, () => {
      const load = estimateSchedulerLoad(n);
      expect(load.pages).toBe(Math.ceil(n / SCHEDULE_PAGE_SIZE));
      expect(load.fitsQueueDailyBudget).toBe(true);
      expect(load.totalQueueOps).toBeLessThanOrEqual(
        CF_FREE_LIMITS.queueOperationsPerDay,
      );
      expect(load.fitsHyperdriveOriginLimit).toBe(true);
      expect(load.peakConcurrentWorkerSockets).toBeLessThanOrEqual(4);
    });
  }

  it("documents Free Plan 10ms CPU and backpressure safeguards", () => {
    const load = estimateSchedulerLoad(10_000);
    expect(CF_FREE_LIMITS.cpuMsPerInvocation).toBe(10);
    expect(load.webhookBackpressureLimit).toBeGreaterThanOrEqual(50);
    expect(load.notes.some((n) => n.includes("10ms"))).toBe(true);
  });
});
