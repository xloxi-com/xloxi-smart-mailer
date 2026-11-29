/**
 * Free Plan scale simulation — estimates queue ops / ticks for audience sizes.
 * Does not touch production DB or send email.
 */
import { describe, expect, it } from "vitest";
import { SCHEDULE_PAGE_SIZE } from "./schedule-audience.server";
import {
  SCHEDULER_CHAIN_DELAY_MS,
  SCHEDULER_TICK_BUDGET_MS,
} from "./scheduler.server";

/** Published Cloudflare Workers Free Plan limits (docs, 2025). */
export const CF_FREE_LIMITS = {
  cpuMsPerInvocation: 10,
  wallClockMsPerInvocation: 30_000,
  queueOperationsPerDay: 10_000,
  /** Approx ops per tick: 1 send + 1 consume (+ retries rare). */
  queueOpsPerTick: 2,
  cronTriggersIncluded: true,
  hyperdriveIncluded: true,
} as const;

export function estimateSchedulerLoad(subscriberCount: number) {
  const pages = Math.max(1, Math.ceil(subscriberCount / SCHEDULE_PAGE_SIZE));
  const queueOps = pages * CF_FREE_LIMITS.queueOpsPerTick;
  const queueOpsPctOfDaily =
    (queueOps / CF_FREE_LIMITS.queueOperationsPerDay) * 100;
  // Optimistic: most tick time is I/O (Shopify GraphQL + Postgres), not CPU.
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
    queueOps,
    queueOpsPctOfDaily: Number(queueOpsPctOfDaily.toFixed(2)),
    tickBudgetMs: SCHEDULER_TICK_BUDGET_MS,
    chainDelayMs: SCHEDULER_CHAIN_DELAY_MS,
    estimatedCpuMsPerTick,
    cpuRisk,
    fitsQueueDailyBudget: queueOps <= CF_FREE_LIMITS.queueOperationsPerDay,
    notes: [
      "I/O wait (fetch/DB) does not count toward Workers CPU time.",
      "SSR Shopify Admin routes may exceed 10ms CPU on Free — measure in staging.",
      "Do not process 10k subscribers in one invocation; use resumable queue pages.",
    ],
  };
}

describe("Cloudflare Free Plan scheduler scale estimates", () => {
  for (const n of [100, 500, 1_000, 5_000, 10_000]) {
    it(`models ${n} subscribers as resumable queue pages`, () => {
      const load = estimateSchedulerLoad(n);
      expect(load.pages).toBe(Math.ceil(n / SCHEDULE_PAGE_SIZE));
      expect(load.fitsQueueDailyBudget).toBe(true);
      expect(load.queueOps).toBe(load.pages * 2);
      // Single Mon/Thu wave for 10k = 100 pages = 200 ops ≪ 10k/day
      expect(load.queueOpsPctOfDaily).toBeLessThan(10);
    });
  }

  it("documents Free Plan CPU as the primary risk, not Queues", () => {
    const load = estimateSchedulerLoad(10_000);
    expect(CF_FREE_LIMITS.cpuMsPerInvocation).toBe(10);
    expect(load.notes.some((n) => n.includes("10ms"))).toBe(true);
  });
});
