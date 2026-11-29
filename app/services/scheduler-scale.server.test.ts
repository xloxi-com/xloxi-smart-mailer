/**
 * Scale simulation without Shopify Messaging sends.
 * - Keyset pagination verified at 100…10_000
 * - Full scheduler drain verified at 100 / 500 / 1_000
 * - Soft throttle defers remainder (never permanently excludes)
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { runEmailScheduler } from "./scheduler.server";
import {
  countDueSubscribers,
  fetchDueSubscriberPage,
  SCHEDULE_PAGE_SIZE,
} from "./schedule-audience.server";
import { DURABLE_LOCKS } from "./job-queue.server";

const prisma = new PrismaClient();

describe("scalable schedule audience", () => {
  let shopId: string;
  const prefix = `scale-${Date.now()}`;

  beforeAll(async () => {
    const shop = await prisma.shop.create({
      data: {
        shopDomain: `${prefix}.myshopify.com`,
        name: "Scale Sim",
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
      where: { id: DURABLE_LOCKS.scheduler },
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
    const now = new Date();
    const rows = Array.from({ length: count }, (_, i) => ({
      shopId,
      shopifyCustomerGid: `gid://shopify/Customer/scale${prefix}${i}`,
      email: `scale${i}@example.com`,
      emailNormalized: `scale${i}@example.com`,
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

  async function pageAllDue(count: number) {
    await seedDue(count);
    const now = new Date();
    const seen = new Set<string>();
    let cursor: { id: string; nextEmailAt: Date | null } | null = null;
    let pages = 0;
    for (;;) {
      const page = await fetchDueSubscriberPage({
        shopId,
        now,
        pageSize: SCHEDULE_PAGE_SIZE,
        cursor,
      });
      if (page.length === 0) break;
      pages += 1;
      expect(page.length).toBeLessThanOrEqual(SCHEDULE_PAGE_SIZE);
      for (const row of page) {
        expect(seen.has(row.id)).toBe(false);
        seen.add(row.id);
      }
      cursor = {
        id: page[page.length - 1]!.id,
        nextEmailAt: page[page.length - 1]!.nextEmailAt,
      };
      if (page.length < SCHEDULE_PAGE_SIZE) break;
    }
    expect(seen.size).toBe(count);
    expect(pages).toBe(Math.ceil(count / SCHEDULE_PAGE_SIZE));
  }

  it("pages 100 without duplicates", async () => {
    await pageAllDue(100);
  }, 60_000);

  it("pages 500 without duplicates", async () => {
    await pageAllDue(500);
  }, 60_000);

  it("pages 1_000 without duplicates", async () => {
    await pageAllDue(1_000);
  }, 90_000);

  it("pages 5_000 without duplicates", async () => {
    await pageAllDue(5_000);
  }, 120_000);

  it("pages 10_000 without duplicates", async () => {
    await pageAllDue(10_000);
  }, 180_000);

  async function drainScale(scale: number) {
    await seedDue(scale);
    const now = new Date("2026-11-30T14:00:00.000Z");
    const taggedIds = new Set<string>();
    let ticks = 0;
    const maxTicks = Math.ceil(scale / SCHEDULE_PAGE_SIZE) + 3;

    while (ticks < maxTicks) {
      ticks += 1;
      await clearSchedulerLock();
      const pendingIds: string[] = [];
      const result = await runEmailScheduler({
        now,
        shopId,
        dryRun: true,
        budgetMs: 120_000,
        workerId: `scale-${scale}-${ticks}`,
        tagRequest: async (row) => {
          if (taggedIds.has(row.id)) throw new Error("duplicate_tag");
          taggedIds.add(row.id);
          pendingIds.push(row.id);
        },
      });
      if (pendingIds.length > 0) {
        await prisma.subscriber.updateMany({
          where: { id: { in: pendingIds } },
          data: { pendingBatchId: `sim-batch-${ticks}` },
        });
      }
      expect(result.locked).toBe(true);
      if ((await countDueSubscribers(shopId, now)) === 0) break;
    }

    // Empty-page tick marks ScheduleRun COMPLETED after the due set is cleared.
    await clearSchedulerLock();
    await runEmailScheduler({
      now,
      shopId,
      dryRun: true,
      budgetMs: 30_000,
      workerId: `scale-${scale}-final`,
      tagRequest: async () => undefined,
    });

    expect(taggedIds.size).toBe(scale);
    expect(await countDueSubscribers(shopId, now)).toBe(0);
    const run = await prisma.scheduleRun.findFirst({
      where: { shopId },
      orderBy: { updatedAt: "desc" },
    });
    expect(run?.queued).toBe(scale);
    expect(run?.status).toBe("COMPLETED");
  }

  it("scheduler drains 100 with resume + no duplicates", async () => {
    await drainScale(100);
  }, 120_000);

  it("scheduler drains 500 with resume + no duplicates", async () => {
    await drainScale(500);
  }, 180_000);

  it("scheduler drains 1_000 with resume + no duplicates", async () => {
    await drainScale(1_000);
  }, 240_000);

  it("soft daily throttle defers remainder without excluding", async () => {
    await seedDue(250);
    await prisma.automationSettings.update({
      where: { shopId },
      data: { maxEmailsPerDay: 50, maxEmailsPerHour: 50 },
    });
    const now = new Date("2026-11-30T14:00:00.000Z");
    await clearSchedulerLock();

    const tagged = new Set<string>();
    const pendingIds: string[] = [];
    await runEmailScheduler({
      now,
      shopId,
      dryRun: true,
      budgetMs: 60_000,
      workerId: "throttle-1",
      tagRequest: async (row) => {
        tagged.add(row.id);
        pendingIds.push(row.id);
      },
    });
    if (pendingIds.length) {
      await prisma.subscriber.updateMany({
        where: { id: { in: pendingIds } },
        data: { pendingBatchId: "sim-throttle" },
      });
    }

    const dueAfter = await countDueSubscribers(shopId, now);
    expect(tagged.size).toBeLessThanOrEqual(50);
    expect(tagged.size + dueAfter).toBe(250);
    expect(dueAfter).toBeGreaterThan(0);

    await prisma.automationSettings.update({
      where: { shopId },
      data: { maxEmailsPerDay: 100_000, maxEmailsPerHour: 100_000 },
    });
  }, 120_000);
});
