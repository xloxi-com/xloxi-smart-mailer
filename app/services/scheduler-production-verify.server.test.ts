/**
 * Final production verification (commit e178aff lineage).
 * Simulates drain/resume/dedupe at 5k and 10k — never sends real bulk email.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  runEmailScheduler,
  SCHEDULER_MAX_CHAIN_WAIT_MS,
  SCHEDULER_SOFT_CAP_RESUME_MS,
} from "./scheduler.server";
import { countDueSubscribers, SCHEDULE_PAGE_SIZE } from "./schedule-audience.server";
import { DURABLE_LOCKS } from "./job-queue.server";

const prisma = new PrismaClient();

describe("production verification — scheduler e178aff", () => {
  let shopId: string;
  const prefix = `prodver-${Date.now()}`;

  beforeAll(async () => {
    const shop = await prisma.shop.create({
      data: {
        shopDomain: `${prefix}.myshopify.com`,
        name: "Prod Verify",
        automationSettings: {
          create: {
            automationEnabled: true,
            appSchedulerEnabled: true,
            testMode: true,
            dryRun: true,
            maxEmailsPerRun: 100,
            maxEmailsPerHour: 100_000,
            maxEmailsPerDay: 100_000,
          },
        },
      },
    });
    shopId = shop.id;
  });

  afterAll(async () => {
    await prisma.durableLock.updateMany({
      where: {
        OR: [
          { id: DURABLE_LOCKS.scheduler },
          { id: { startsWith: `${DURABLE_LOCKS.scheduler}:` } },
        ],
      },
      data: { lockedBy: null, lockedUntil: null },
    });
    await prisma.scheduleRun.deleteMany({ where: { shopId } });
    await prisma.subscriber.deleteMany({ where: { shopId } });
    await prisma.automationSettings.deleteMany({ where: { shopId } });
    await prisma.shop.deleteMany({ where: { id: shopId } });
    await prisma.$disconnect();
  });

  async function clearSchedulerLock() {
    await prisma.durableLock.updateMany({
      where: {
        OR: [
          { id: DURABLE_LOCKS.scheduler },
          { id: { startsWith: `${DURABLE_LOCKS.scheduler}:` } },
        ],
      },
      data: { lockedBy: null, lockedUntil: null },
    });
  }

  async function seedDue(count: number) {
    await clearSchedulerLock();
    await prisma.scheduleRun.deleteMany({ where: { shopId } });
    await prisma.subscriber.deleteMany({ where: { shopId } });
    await prisma.automationSettings.update({
      where: { shopId },
      data: {
        maxEmailsPerRun: 100,
        maxEmailsPerHour: 100_000,
        maxEmailsPerDay: 100_000,
      },
    });
    const now = new Date();
    const rows = Array.from({ length: count }, (_, i) => ({
      shopId,
      shopifyCustomerGid: `gid://shopify/Customer/pv${prefix}${i}`,
      email: `pv${i}@example.com`,
      emailNormalized: `pv${i}@example.com`,
      marketingConsentState: "SUBSCRIBED" as const,
      eligible: true,
      isSuppressed: false,
      paused: false,
      nextEmailAt: new Date(now.getTime() - (count - i) * 1000),
      currentCycleNumber: 1,
      subjectCycleNumber: 1,
    }));
    for (let i = 0; i < rows.length; i += 500) {
      await prisma.subscriber.createMany({ data: rows.slice(i, i + 500) });
    }
  }

  async function drainAudience(options: {
    scale: number;
    now: Date;
    maxEmailsPerHour?: number;
    maxEmailsPerDay?: number;
    interruptAfterTicks?: number;
    resumeOnWeekday?: Date;
  }) {
    await seedDue(options.scale);
    if (
      options.maxEmailsPerHour != null ||
      options.maxEmailsPerDay != null
    ) {
      await prisma.automationSettings.update({
        where: { shopId },
        data: {
          maxEmailsPerHour: options.maxEmailsPerHour ?? 100_000,
          maxEmailsPerDay: options.maxEmailsPerDay ?? 100_000,
        },
      });
    }

    let now = options.now;
    const taggedIds = new Set<string>();
    let ticks = 0;
    let softCapDefers = 0;
    const maxTicks =
      Math.ceil(options.scale / Math.min(SCHEDULE_PAGE_SIZE, options.maxEmailsPerDay ?? SCHEDULE_PAGE_SIZE)) *
        4 +
      50;

    while (ticks < maxTicks) {
      ticks += 1;
      await clearSchedulerLock();
      const pendingIds: string[] = [];
      const result = await runEmailScheduler({
        now,
        shopId,
        dryRun: true,
        budgetMs: 120_000,
        workerId: `pv-${options.scale}-${ticks}`,
        tagRequest: async (row) => {
          if (taggedIds.has(row.id)) throw new Error("duplicate_tag");
          taggedIds.add(row.id);
          pendingIds.push(row.id);
        },
      });
      expect(result.locked).toBe(true);
      if (pendingIds.length > 0) {
        await prisma.subscriber.updateMany({
          where: { id: { in: pendingIds } },
          data: { pendingBatchId: `pv-batch-${ticks}` },
        });
      }

      const shopResult = result.shops[0];
      if (shopResult?.status === "DEFERRED") {
        softCapDefers += 1;
        expect(shopResult.hasMore).toBe(true);
        expect(shopResult.continueDelayMs).toBeGreaterThan(0);
        expect(shopResult.continueDelayMs).toBeLessThanOrEqual(
          SCHEDULER_MAX_CHAIN_WAIT_MS,
        );
        const run = await prisma.scheduleRun.findFirst({
          where: { shopId },
          orderBy: { updatedAt: "desc" },
        });
        expect(run?.nextAttemptAt).toBeTruthy();
        now = new Date(
          Math.max(
            now.getTime() + 1_000,
            (run!.nextAttemptAt?.getTime() ?? now.getTime()) + 1,
          ),
        );
      }

      if (
        options.interruptAfterTicks != null &&
        ticks === options.interruptAfterTicks
      ) {
        expect(taggedIds.size).toBeGreaterThan(0);
        expect(taggedIds.size).toBeLessThan(options.scale);
        break;
      }

      if ((await countDueSubscribers(shopId, now)) === 0) break;
    }

    if (options.resumeOnWeekday) {
      now = options.resumeOnWeekday;
      while (ticks < maxTicks) {
        ticks += 1;
        await clearSchedulerLock();
        const pendingIds: string[] = [];
        const result = await runEmailScheduler({
          now,
          shopId,
          dryRun: true,
          budgetMs: 120_000,
          workerId: `pv-resume-${ticks}`,
          tagRequest: async (row) => {
            if (taggedIds.has(row.id)) throw new Error("duplicate_tag");
            taggedIds.add(row.id);
            pendingIds.push(row.id);
          },
        });
        expect(result.locked).toBe(true);
        expect(result.shops.length).toBeGreaterThan(0);
        if (pendingIds.length > 0) {
          await prisma.subscriber.updateMany({
            where: { id: { in: pendingIds } },
            data: { pendingBatchId: `pv-resume-${ticks}` },
          });
        }
        const shopResult = result.shops[0];
        if (shopResult?.status === "DEFERRED") {
          softCapDefers += 1;
          const run = await prisma.scheduleRun.findFirst({
            where: { shopId },
            orderBy: { updatedAt: "desc" },
          });
          now = new Date(
            Math.max(
              now.getTime() + 1_000,
              (run?.nextAttemptAt?.getTime() ?? now.getTime()) + 1,
            ),
          );
        }
        if ((await countDueSubscribers(shopId, now)) === 0) break;
      }
    }

    await clearSchedulerLock();
    await runEmailScheduler({
      now,
      shopId,
      dryRun: true,
      budgetMs: 30_000,
      workerId: `pv-${options.scale}-final`,
      tagRequest: async () => undefined,
    });

    expect(taggedIds.size).toBe(options.scale);
    expect(await countDueSubscribers(shopId, now)).toBe(0);
    const run = await prisma.scheduleRun.findFirst({
      where: { shopId },
      orderBy: { updatedAt: "desc" },
    });
    expect(run?.queued).toBe(options.scale);
    expect(run?.status).toBe("COMPLETED");
    expect(run?.deferred).toBe(0);
    return { taggedIds, ticks, softCapDefers, run };
  }

  it("drains 5_000 with resume + dedupe + no silent skips", async () => {
    const { softCapDefers } = await drainAudience({
      scale: 5_000,
      now: new Date("2026-11-30T14:00:00.000Z"), // Monday
    });
    expect(softCapDefers).toBe(0);
  }, 1_200_000);

  it("drains 10_000 with resume + dedupe + no silent skips", async () => {
    await drainAudience({
      scale: 10_000,
      now: new Date("2026-11-30T14:00:00.000Z"),
    });
  }, 2_400_000);

  it("hourly + daily soft caps still complete same Mon/Thu day", async () => {
    const monday = new Date("2026-11-30T14:00:00.000Z");
    const { softCapDefers, run } = await drainAudience({
      scale: 250,
      now: monday,
      maxEmailsPerHour: 50,
      maxEmailsPerDay: 50,
    });
    expect(softCapDefers).toBeGreaterThan(0);
    expect(run?.scheduleDate).toBe("2026-11-30");
    expect(run?.completedAt).toBeTruthy();
    expect(run!.completedAt!.toISOString().slice(0, 10)).toBe("2026-11-30");
  }, 600_000);

  it("interrupted self-chain resumes deferred work on a non-Mon/Thu day", async () => {
    const monday = new Date("2026-11-30T14:00:00.000Z");
    // Wednesday — not a schedule weekday
    const wednesday = new Date("2026-12-02T10:00:00.000Z");
    expect(monday.getUTCDay()).toBe(1);
    expect(wednesday.getUTCDay()).toBe(3);

    await drainAudience({
      scale: 350,
      now: monday,
      interruptAfterTicks: 2,
      resumeOnWeekday: wednesday,
    });
  }, 600_000);

  it("soft-cap continueDelayMs is capped for Hobby function budget", () => {
    expect(SCHEDULER_SOFT_CAP_RESUME_MS).toBeGreaterThan(
      SCHEDULER_MAX_CHAIN_WAIT_MS,
    );
    expect(SCHEDULER_MAX_CHAIN_WAIT_MS).toBeLessThanOrEqual(280_000);
  });
});
