/**
 * Verify one-customer Cloudflare smoke test outcomes (read-only).
 */
import { config } from "dotenv";
config();

import { PrismaClient } from "@prisma/client";

const EMAIL = "buy.daazmo@gmail.com";
const SMOKE_KEY = process.env.SMOKE_TEST_IDEM_KEY?.trim() ?? "";

const p = new PrismaClient();

async function main() {
  const shop = await p.shop.findUniqueOrThrow({
    where: { shopDomain: "days-and-nights-3366.myshopify.com" },
  });
  const sub = await p.subscriber.findFirstOrThrow({
    where: {
      shopId: shop.id,
      email: { equals: EMAIL, mode: "insensitive" },
    },
  });

  const since = new Date(Date.now() - 45 * 60 * 1000);
  const jobs = await p.emailJob.findMany({
    where: { subscriberId: sub.id, createdAt: { gte: since } },
    orderBy: { createdAt: "desc" },
    include: {
      products: { orderBy: { position: "asc" } },
    },
  });

  const smokeRuns = await p.scheduleRun.findMany({
    where: {
      shopId: shop.id,
      scheduleDate: { startsWith: "smoke:" },
    },
    orderBy: { createdAt: "desc" },
    take: 3,
  });

  const lock = SMOKE_KEY
    ? await p.durableLock.findUnique({
        where: { id: `smoke-idem:${SMOKE_KEY}` },
      })
    : await p.durableLock.findFirst({
        where: { id: { startsWith: "smoke-idem:cf-smoke-" } },
        orderBy: { updatedAt: "desc" },
      });

  const webhooks = await p.webhookEvent.findMany({
    where: {
      shopId: shop.id,
      resourceGid: sub.shopifyCustomerGid,
      createdAt: { gte: since },
    },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: {
      id: true,
      topic: true,
      status: true,
      createdAt: true,
      processedAt: true,
      lastError: true,
    },
  });

  const latest = jobs[0] ?? null;
  const productChecks =
    latest?.products.map((pr) => ({
      position: pr.position,
      handle: pr.handle,
      title: pr.title,
      hasImage: Boolean(pr.imageUrl),
      hasPrice: pr.price != null,
      hasLink: Boolean(pr.productUrl || pr.handle),
      imageUrl: pr.imageUrl,
      price: pr.price,
      currencyCode: pr.currencyCode,
      productUrl: pr.productUrl,
    })) ?? [];

  const otherTagged = await p.emailJob.count({
    where: {
      shopId: shop.id,
      subscriberId: { not: sub.id },
      triggerSource: { in: ["flow_request", "app_scheduler"] },
      createdAt: { gte: since },
    },
  });

  console.log(
    JSON.stringify(
      {
        ok:
          latest != null &&
          latest.flowStatus === "ACKNOWLEDGED" &&
          latest.products.length === 4 &&
          productChecks.every((c) => c.hasImage && c.hasPrice && c.hasLink) &&
          otherTagged === 0,
        subscriberId: sub.id,
        nextEmailAt: sub.nextEmailAt,
        latestJob: latest
          ? {
              id: latest.id,
              flowStatus: latest.flowStatus,
              status: latest.status,
              selectedSubjectFlowKey: latest.selectedSubjectFlowKey,
              idempotencyKey: latest.idempotencyKey,
              createdAt: latest.createdAt,
              acknowledgedAt: latest.acknowledgedAt,
              productCount: latest.products.length,
            }
          : null,
        productChecks,
        smokeRuns: smokeRuns.map((r) => ({
          id: r.id,
          scheduleDate: r.scheduleDate,
          status: r.status,
          queued: r.queued,
          failed: r.failed,
          completedAt: r.completedAt,
        })),
        smokeLock: lock
          ? {
              id: lock.id,
              lockedBy: lock.lockedBy,
              lockedUntil: lock.lockedUntil,
            }
          : null,
        webhooks,
        otherSubscribersTaggedSinceWindow: otherTagged,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => p.$disconnect());
