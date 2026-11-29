/**
 * Verify Random Selection search can find wndgayan beyond the old first-50 window.
 * Read-only; no emails; uses Node Prisma client (not Workers WASM).
 */
import { config } from "dotenv";
config();

import { PrismaClient } from "@prisma/client";

const p = new PrismaClient();

async function search(shopId: string, q: string, page = 1, pageSize = 25) {
  const lowered = q.trim().toLowerCase();
  const digits = q.replace(/\D/g, "");
  const where = {
    shopId,
    deletedAt: null as null,
    OR: [
      { emailNormalized: { contains: lowered } },
      { shopifyCustomerGid: { contains: q.trim() } },
      ...(digits.length >= 6
        ? [{ shopifyCustomerGid: { contains: `Customer/${digits}` } }]
        : []),
    ],
  };
  const [total, rows] = await Promise.all([
    p.subscriber.count({ where }),
    p.subscriber.findMany({
      where,
      orderBy: [{ emailNormalized: "asc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        emailNormalized: true,
        shopifyCustomerGid: true,
        marketingConsentState: true,
        eligible: true,
        paused: true,
        isSuppressed: true,
      },
    }),
  ]);
  return { total, rows };
}

async function main() {
  const shop = await p.shop.findUniqueOrThrow({
    where: { shopDomain: "days-and-nights-3366.myshopify.com" },
  });

  const total = await p.subscriber.count({
    where: { shopId: shop.id, deletedAt: null },
  });
  const first50 = await p.subscriber.findMany({
    where: {
      shopId: shop.id,
      deletedAt: null,
      marketingConsentState: "SUBSCRIBED",
    },
    orderBy: { updatedAt: "desc" },
    take: 50,
    select: { emailNormalized: true },
  });
  const inOldWindow = first50.some(
    (r) => r.emailNormalized === "wndgayan@gmail.com",
  );

  const byEmail = await search(shop.id, "wndgayan@gmail.com");
  const byPartial = await search(shop.id, "wndgayan");
  const byId = await search(shop.id, "7211946246443");
  const empty = await search(shop.id, "definitely-not-a-real-subscriber-xyz");

  const hit = byEmail.rows.find(
    (r) => r.emailNormalized === "wndgayan@gmail.com",
  );

  console.log(
    JSON.stringify(
      {
        ok:
          Boolean(hit) &&
          hit?.marketingConsentState === "SUBSCRIBED" &&
          hit.eligible &&
          !hit.paused &&
          !hit.isSuppressed &&
          empty.total === 0 &&
          total > 50 &&
          !inOldWindow,
        total,
        inOldFirst50Window: inOldWindow,
        foundExact: Boolean(hit),
        hit,
        byPartialTotal: byPartial.total,
        byIdEmails: byId.rows.map((r) => r.emailNormalized),
        emptyTotal: empty.total,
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
