import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  EmailJobStatus,
  MarketingConsentState,
  PrismaClient,
} from "@prisma/client";
import {
  commitSubjectHistoryAfterAck,
  ensureDefaultEmailSubjects,
  selectNextEmailSubject,
} from "./subject-rotation.server";
import { DEFAULT_EMAIL_SUBJECTS } from "./default-email-subjects.server";

const prisma = new PrismaClient();
const SHOP = `subject-rot-${process.pid}.myshopify.com`;

describe("subject rotation", () => {
  let shopId: string;
  let subscriberId: string;

  beforeEach(async () => {
    await prisma.shop.deleteMany({ where: { shopDomain: SHOP } });
    const shop = await prisma.shop.create({
      data: {
        shopDomain: SHOP,
        automationSettings: { create: {} },
      },
    });
    shopId = shop.id;
    const sub = await prisma.subscriber.create({
      data: {
        shopId,
        shopifyCustomerGid: "gid://shopify/Customer/subj-1",
        email: "subj@example.com",
        emailNormalized: "subj@example.com",
        marketingConsentState: MarketingConsentState.SUBSCRIBED,
        eligible: true,
        subjectCycleNumber: 1,
      },
    });
    subscriberId = sub.id;
  });

  afterAll(async () => {
    await prisma.shop.deleteMany({ where: { shopDomain: SHOP } });
    await prisma.$disconnect();
  });

  it("seeds 20 default subjects once", async () => {
    const created = await prisma.$transaction((tx) =>
      ensureDefaultEmailSubjects(tx, shopId),
    );
    expect(created).toBe(DEFAULT_EMAIL_SUBJECTS.length);
    const again = await prisma.$transaction((tx) =>
      ensureDefaultEmailSubjects(tx, shopId),
    );
    expect(again).toBe(0);
    const count = await prisma.emailSubject.count({
      where: { shopId, deletedAt: null },
    });
    expect(count).toBe(20);
  });

  it("does not repeat subjects until the cycle is exhausted", async () => {
    await prisma.$transaction((tx) => ensureDefaultEmailSubjects(tx, shopId));
    const enabled = await prisma.emailSubject.findMany({
      where: { shopId, enabled: true, deletedAt: null },
    });
    // Use a small enabled set for a fast cycle test.
    await prisma.emailSubject.updateMany({
      where: { shopId, flowKey: { notIn: ["01", "02", "03"] } },
      data: { enabled: false },
    });

    const used = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const pick = await prisma.$transaction(async (tx) => {
        const sub = await tx.subscriber.findUniqueOrThrow({
          where: { id: subscriberId },
        });
        const selected = await selectNextEmailSubject(tx, {
          shopId,
          subscriberId,
          subjectCycleNumber: sub.subjectCycleNumber,
        });
        expect(selected).not.toBeNull();
        await tx.emailJob.updateMany({
          where: {
            shopId,
            subscriberId,
            status: {
              in: [
                EmailJobStatus.PENDING,
                EmailJobStatus.PROCESSING,
                EmailJobStatus.RETRY_SCHEDULED,
              ],
            },
          },
          data: {
            status: EmailJobStatus.ACCEPTED,
            completedAt: new Date(),
          },
        });
        const job = await tx.emailJob.create({
          data: {
            shopId,
            subscriberId,
            idempotencyKey: `subj-test-${i}-${Date.now()}`,
            cycleNumber: 1,
            productSnapshot: {},
            status: EmailJobStatus.ACCEPTED,
            completedAt: new Date(),
            selectedSubjectId: selected!.id,
            selectedSubjectFlowKey: selected!.flowKey,
            selectedSubjectLine: selected!.subjectLine,
            selectedSubjectCycleNumber: selected!.cycleNumber,
          },
        });
        await commitSubjectHistoryAfterAck(tx, {
          shopId,
          subscriberId,
          emailSubjectId: selected!.id,
          cycleNumber: selected!.cycleNumber,
          emailJobId: job.id,
        });
        return selected!;
      });
      expect(used.has(pick.id)).toBe(false);
      used.add(pick.id);
    }

    expect(used.size).toBe(3);

    const next = await prisma.$transaction(async (tx) => {
      const sub = await tx.subscriber.findUniqueOrThrow({
        where: { id: subscriberId },
      });
      return selectNextEmailSubject(tx, {
        shopId,
        subscriberId,
        subjectCycleNumber: sub.subjectCycleNumber,
      });
    });
    expect(next?.startedNewCycle).toBe(true);
    expect(next?.cycleNumber).toBe(2);
    void enabled;
  });
});
