/**
 * Production reliability test suite for Cloudflare Workers Free Plan:
 * 1. Fast non-blocking webhook ingress + Queue coalescing + Deduplication
 * 2. Per-customer `customers/update` event coalescing & ordering
 * 3. Bounded consumer concurrency, retries, exponential backoff & DLQ audit
 * 4. Stale PROCESSING webhook lease recovery & 30m auto-retry safety window
 * 5. Database saturation (`P2037` / `53300`) retry + Worker isolate ALS safety
 * 6. Safe stuck `xloxi-request` reconciliation & `next_selection_at` sync
 * 7. Campaign Report window resolution & status classification
 */
import type { WebhookEvent } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  isTransientDbSaturationError,
  withDbSaturationRetry,
} from "../db.server";
import {
  getWorkerEnv,
  getWorkerRequestScope,
  runWithWorkerRequest,
} from "../lib/execution-context.server";
import {
  coalesceClaimedWebhookEvents,
  enqueueWebhookIngressWakeup,
  handleDeadLetterQueueBatch,
  handleWebhookQueueBatch,
  resetWebhookIngressCoalescer,
  WEBHOOK_INGRESS_COALESCE_MS,
  WEBHOOK_INGRESS_DELAY_SECONDS,
} from "../jobs/webhook-queue.server";
import {
  computeWebhookBackoffMs,
  WEBHOOK_MAX_AUTO_RETRY_AGE_MS,
} from "./webhook-events.server";
import {
  isWithinLiveCampaignWindow,
  LIVE_REQUEST_RECONCILE_WINDOW_MS,
} from "./stuck-request-recovery.server";
import {
  parseScheduleDateToSlotStart,
  resolveLatestCampaignSlotStart,
} from "./campaign-report.server";
import {
  campaignStatusBadgeTone,
  campaignStatusLabel,
} from "../utils/campaign-report";

function fakeWebhookEvent(
  overrides: Partial<WebhookEvent> & { id: string },
): WebhookEvent {
  const now = new Date("2026-12-03T14:01:00.000Z");
  return {
    id: overrides.id,
    shopId: overrides.shopId ?? "shop_1",
    shopDomain: overrides.shopDomain ?? "days-and-nights-3366.myshopify.com",
    topic: overrides.topic ?? "CUSTOMERS_UPDATE",
    webhookId: overrides.webhookId ?? `wh_${overrides.id}`,
    apiVersion: "2026-10",
    status: overrides.status ?? "PROCESSING",
    attemptCount: overrides.attemptCount ?? 1,
    maxAttempts: overrides.maxAttempts ?? 5,
    nextRetryAt: overrides.nextRetryAt ?? null,
    leaseOwner: overrides.leaseOwner ?? "worker_1",
    leaseExpiresAt: overrides.leaseExpiresAt ?? new Date(now.getTime() + 90_000),
    resourceGid: overrides.resourceGid ?? "gid://shopify/Customer/7211946246443",
    resourceUpdatedAt: now,
    payloadHash: "hash",
    safePayload: {},
    processedAt: null,
    lastError: null,
    processingError: null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: now,
  };
}

describe("1. Webhook Queue ingress coalescing & fast non-blocking dispatch", () => {
  beforeEach(() => {
    resetWebhookIngressCoalescer();
  });

  it("enqueues first wake-up with +2s delay and coalesces burst within 1s window", async () => {
    const sent: Array<{ body: unknown; options?: QueueSendOptions }> = [];
    const mockQueue = {
      send: vi.fn(async (body: unknown, options?: QueueSendOptions) => {
        sent.push({ body, options });
      }),
    } as unknown as Queue;

    const t0 = 1_700_000_000_000;
    const first = await enqueueWebhookIngressWakeup({
      queue: mockQueue,
      shopDomain: "days-and-nights-3366.myshopify.com",
      eventId: "ev_1",
      nowMs: t0,
    });
    expect(first).toEqual({ queued: true, coalesced: false });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.options?.delaySeconds).toBe(WEBHOOK_INGRESS_DELAY_SECONDS);
    expect(WEBHOOK_INGRESS_DELAY_SECONDS * 1000).toBeGreaterThan(
      WEBHOOK_INGRESS_COALESCE_MS,
    );

    // 49 concurrent burst webhooks inside the 1s coalesce window send 0 extra queue ops
    for (let i = 2; i <= 50; i++) {
      const burst = await enqueueWebhookIngressWakeup({
        queue: mockQueue,
        shopDomain: "days-and-nights-3366.myshopify.com",
        eventId: `ev_${i}`,
        nowMs: t0 + i * 15,
      });
      expect(burst).toEqual({ queued: true, coalesced: true });
    }
    expect(sent).toHaveLength(1);

    // After the 1s window expires, a new burst schedules a fresh wake-up
    const afterWindow = await enqueueWebhookIngressWakeup({
      queue: mockQueue,
      shopDomain: "days-and-nights-3366.myshopify.com",
      eventId: "ev_51",
      nowMs: t0 + WEBHOOK_INGRESS_COALESCE_MS + 5,
    });
    expect(afterWindow).toEqual({ queued: true, coalesced: false });
    expect(sent).toHaveLength(2);
  });

  it("clears coalesce window if queue.send throws so the next webhook retries", async () => {
    let shouldFail = true;
    const mockQueue = {
      send: vi.fn(async () => {
        if (shouldFail) throw new Error("queue_transient_error");
      }),
    } as unknown as Queue;

    const t0 = 1_700_000_000_000;
    const failed = await enqueueWebhookIngressWakeup({
      queue: mockQueue,
      shopDomain: "days-and-nights-3366.myshopify.com",
      eventId: "ev_fail",
      nowMs: t0,
    });
    expect(failed).toEqual({ queued: false, coalesced: false });

    shouldFail = false;
    const recovered = await enqueueWebhookIngressWakeup({
      queue: mockQueue,
      shopDomain: "days-and-nights-3366.myshopify.com",
      eventId: "ev_retry",
      nowMs: t0 + 50,
    });
    expect(recovered).toEqual({ queued: true, coalesced: false });
  });
});

describe("2. Per-customer customers/update webhook coalescing", () => {
  it("collapses burst customers/update events for the same customer while preserving distinct customers and other topics", () => {
    const events = [
      fakeWebhookEvent({
        id: "e1",
        topic: "CUSTOMERS_UPDATE",
        resourceGid: "gid://shopify/Customer/100",
      }),
      fakeWebhookEvent({
        id: "e2",
        topic: "PRODUCTS_UPDATE",
        resourceGid: "gid://shopify/Product/999",
      }),
      fakeWebhookEvent({
        id: "e3",
        topic: "customers/update",
        resourceGid: "gid://shopify/Customer/100",
      }),
      fakeWebhookEvent({
        id: "e4",
        topic: "CUSTOMERS_UPDATE",
        resourceGid: "gid://shopify/Customer/200",
      }),
      fakeWebhookEvent({
        id: "e5",
        topic: "CUSTOMERS_UPDATE",
        resourceGid: "gid://shopify/Customer/100",
      }),
    ];

    const groups = coalesceClaimedWebhookEvents(events);
    expect(groups).toHaveLength(3);

    // Group 0: Customer 100 — newest event (e5) is primary, e1 & e3 superseded
    expect(groups[0]?.primary.id).toBe("e5");
    expect(groups[0]?.superseded.map((s) => s.id)).toEqual(["e1", "e3"]);

    // Group 1: Product 999 — untouched
    expect(groups[1]?.primary.id).toBe("e2");
    expect(groups[1]?.superseded).toHaveLength(0);

    // Group 2: Customer 200 — untouched
    expect(groups[2]?.primary.id).toBe("e4");
    expect(groups[2]?.superseded).toHaveLength(0);
  });
});

describe("3. Webhook exponential backoff, retries & DLQ handling", () => {
  it("computes bounded exponential backoff up to 120s", () => {
    const b1 = computeWebhookBackoffMs(1);
    const b2 = computeWebhookBackoffMs(2);
    const b3 = computeWebhookBackoffMs(3);
    const b10 = computeWebhookBackoffMs(10);

    expect(b1).toBeGreaterThanOrEqual(4_000);
    expect(b1).toBeLessThanOrEqual(5_000);
    expect(b2).toBeGreaterThanOrEqual(8_000);
    expect(b3).toBeGreaterThanOrEqual(16_000);
    expect(b10).toBeLessThanOrEqual(120_000);
    expect(WEBHOOK_MAX_AUTO_RETRY_AGE_MS).toBe(30 * 60 * 1000);
  });

  it("retries Cloudflare Queue messages with exponential delay when DB is unavailable", async () => {
    const prevUrl = process.env.DATABASE_URL;
    const prevDirect = process.env.DIRECT_URL;
    process.env.DATABASE_URL = "";
    process.env.DIRECT_URL = "";

    try {
      const retryFn = vi.fn();
      const ackFn = vi.fn();
      const batch = {
        queue: "xloxi-smart-mailer-webhooks",
        messages: [
          {
            id: "m1",
            timestamp: new Date(),
            body: {
              type: "webhook.drain" as const,
              enqueuedAt: new Date().toISOString(),
            },
            attempts: 3,
            ack: ackFn,
            retry: retryFn,
          },
        ],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      } as unknown as MessageBatch<{
        type: "webhook.drain";
        enqueuedAt: string;
      }>;

      await handleWebhookQueueBatch(batch, {});
      expect(ackFn).not.toHaveBeenCalled();
      expect(retryFn).toHaveBeenCalledTimes(1);
      expect(retryFn).toHaveBeenCalledWith({ delaySeconds: 60 });
    } finally {
      if (prevUrl !== undefined) process.env.DATABASE_URL = prevUrl;
      if (prevDirect !== undefined) process.env.DIRECT_URL = prevDirect;
    }
  });

  it("acknowledges DLQ messages cleanly without throwing even if audit DB is down", async () => {
    const prevUrl = process.env.DATABASE_URL;
    const prevDirect = process.env.DIRECT_URL;
    process.env.DATABASE_URL = "";
    process.env.DIRECT_URL = "";

    try {
      const ackFn = vi.fn();
      const dlqBatch = {
        queue: "xloxi-smart-mailer-webhooks-dlq",
        messages: [
          {
            id: "dlq_1",
            timestamp: new Date(),
            body: {
              type: "webhook.drain",
              shopDomain: "days-and-nights-3366.myshopify.com",
              eventId: "ev_dead",
            },
            attempts: 6,
            ack: ackFn,
            retry: vi.fn(),
          },
        ],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      } as unknown as MessageBatch<unknown>;

      await handleDeadLetterQueueBatch(dlqBatch);
      expect(ackFn).toHaveBeenCalledTimes(1);
    } finally {
      if (prevUrl !== undefined) process.env.DATABASE_URL = prevUrl;
      if (prevDirect !== undefined) process.env.DIRECT_URL = prevDirect;
    }
  });
});

describe("4. Database saturation (P2037 / 53300) resilience & ALS isolate safety", () => {
  it("detects P2037, SQLSTATE 53300, superuser slot exhaustion, and pool timeouts", () => {
    expect(
      isTransientDbSaturationError(
        Object.assign(new Error("Too many database connections"), {
          code: "P2037",
        }),
      ),
    ).toBe(true);
    expect(
      isTransientDbSaturationError(
        new Error(
          "remaining connection slots are reserved for roles with the SUPERUSER attribute",
        ),
      ),
    ).toBe(true);
    expect(
      isTransientDbSaturationError(
        Object.assign(new Error("too_many_connections"), { code: "53300" }),
      ),
    ).toBe(true);
    expect(
      isTransientDbSaturationError(new Error("timeout expired")),
    ).toBe(true);
    expect(
      isTransientDbSaturationError(
        Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
      ),
    ).toBe(false);
  });

  it("retries transient P2037 saturation with backoff and succeeds once a slot frees", async () => {
    let calls = 0;
    const result = await withDbSaturationRetry(
      async () => {
        calls += 1;
        if (calls < 3) {
          throw Object.assign(
            new Error(
              "Too many database connections opened: remaining connection slots are reserved for roles with the SUPERUSER attribute",
            ),
            { code: "P2037" },
          );
        }
        return "recovered_ok";
      },
      { maxAttempts: 4, baseDelayMs: 50, maxDelayMs: 150 },
    );

    expect(result).toBe("recovered_ok");
    expect(calls).toBe(3);
  });

  it("does not retry non-transient query errors", async () => {
    let calls = 0;
    await expect(
      withDbSaturationRetry(
        async () => {
          calls += 1;
          throw Object.assign(new Error("Unique constraint"), { code: "P2002" });
        },
        { maxAttempts: 4, baseDelayMs: 50 },
      ),
    ).rejects.toThrow("Unique constraint");
    expect(calls).toBe(1);
  });

  it("isolates Worker request scopes across concurrent invocations on the same isolate", async () => {
    const fakeCtx = {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    const [a, b] = await Promise.all([
      runWithWorkerRequest(
        fakeCtx,
        async () => {
          getWorkerRequestScope()!.shopifyApp = "app_A";
          await new Promise((r) => setTimeout(r, 25));
          return {
            app: getWorkerRequestScope()?.shopifyApp,
            marker: getWorkerEnv()?.SHOPIFY_API_KEY,
          };
        },
        { SHOPIFY_API_KEY: "key_A" },
      ),
      runWithWorkerRequest(
        fakeCtx,
        async () => {
          getWorkerRequestScope()!.shopifyApp = "app_B";
          await new Promise((r) => setTimeout(r, 10));
          return {
            app: getWorkerRequestScope()?.shopifyApp,
            marker: getWorkerEnv()?.SHOPIFY_API_KEY,
          };
        },
        { SHOPIFY_API_KEY: "key_B" },
      ),
    ]);

    expect(a).toEqual({ app: "app_A", marker: "key_A" });
    expect(b).toEqual({ app: "app_B", marker: "key_B" });
  });
});

describe("5. Stuck xloxi-request live window & next_selection_at synchronization", () => {
  it("allows automatic stuck-request fulfilment only within 45 minutes of Mon/Thu 14:00 UTC", () => {
    expect(LIVE_REQUEST_RECONCILE_WINDOW_MS).toBe(45 * 60 * 1000);

    // Thursday Dec 3 at 14:20 UTC -> inside live window
    const live = isWithinLiveCampaignWindow(
      new Date("2026-12-03T14:20:00.000Z"),
    );
    expect(live.inWindow).toBe(true);
    expect(live.slotStart?.toISOString()).toBe("2026-12-03T14:00:00.000Z");

    // Thursday Dec 3 at 15:10 UTC -> outside live window (requires merchant approval!)
    const expired = isWithinLiveCampaignWindow(
      new Date("2026-12-03T15:10:00.000Z"),
    );
    expect(expired.inWindow).toBe(false);

    // Wednesday -> not a campaign day
    const offDay = isWithinLiveCampaignWindow(
      new Date("2026-12-02T14:10:00.000Z"),
    );
    expect(offDay.inWindow).toBe(false);
    expect(offDay.slotStart).toBeNull();
  });

  it("syncNextSelectionMetafieldIfStale skips equal timestamps and updates stale metafields", async () => {
    const { syncNextSelectionMetafieldIfStale } = await import(
      "./customer-tags-metafields.server"
    );
    const graphqlCalls: Array<{ query: string; variables: unknown }> = [];
    const mockClient: import("../shopify/admin-graphql.server").AdminGraphqlClient =
      {
        graphql: vi.fn(
          async (query: string, opts?: { variables?: unknown }) => {
            graphqlCalls.push({ query, variables: opts?.variables });
            return new Response(
              JSON.stringify({
                data: {
                  metafieldsSet: { userErrors: [] },
                  metafieldsDelete: { deletedMetafields: [], userErrors: [] },
                },
              }),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            );
          },
        ) as unknown as import("../shopify/admin-graphql.server").AdminGraphqlClient["graphql"],
      };

    // Equal within 1s -> zero GraphQL calls
    const same = await syncNextSelectionMetafieldIfStale({
      client: mockClient,
      shop: "days-and-nights-3366.myshopify.com",
      customerGid: "gid://shopify/Customer/7211946246443",
      subscriberNextEmailAt: new Date("2026-12-03T14:00:00.000Z"),
      shopifyNextSelectionAt: "2026-12-03T14:00:00Z",
    });
    expect(same.synced).toBe(false);
    expect(graphqlCalls).toHaveLength(0);

    // Stale Dec 7 on Shopify vs Dec 3 in DB -> updates Shopify metafield to Dec 3
    const updated = await syncNextSelectionMetafieldIfStale({
      client: mockClient,
      shop: "days-and-nights-3366.myshopify.com",
      customerGid: "gid://shopify/Customer/7211946246443",
      subscriberNextEmailAt: new Date("2026-12-03T14:00:00.000Z"),
      shopifyNextSelectionAt: "2026-12-07T14:00:00.000Z",
    });
    expect(updated.synced).toBe(true);
    expect(graphqlCalls).toHaveLength(1);
    expect(JSON.stringify(graphqlCalls[0]?.variables)).toContain(
      "2026-12-03T14:00:00.000Z",
    );
  });
});

describe("6. Campaign Report slot resolution & formatting", () => {
  it("resolves latest Mon/Thu 14:00 UTC campaign slot accurately", () => {
    const thuAfter = resolveLatestCampaignSlotStart(
      new Date("2026-12-03T15:00:00.000Z"),
    );
    expect(thuAfter.toISOString()).toBe("2026-12-03T14:00:00.000Z");

    // Thursday 10:00 UTC (before 14:00 UTC) -> previous Monday Nov 30 14:00 UTC
    const thuBefore = resolveLatestCampaignSlotStart(
      new Date("2026-12-03T10:00:00.000Z"),
    );
    expect(thuBefore.toISOString()).toBe("2026-11-30T14:00:00.000Z");

    const window = parseScheduleDateToSlotStart("2026-12-03");
    expect(window.slotStart.toISOString()).toBe("2026-12-03T14:00:00.000Z");
    expect(window.slotEnd.toISOString()).toBe("2026-12-07T14:00:00.000Z");
  });

  it("maps campaign customer statuses to merchant labels and tones", () => {
    expect(campaignStatusLabel("acknowledged")).toBe("Acknowledged");
    expect(campaignStatusBadgeTone("acknowledged")).toBe("success");
    expect(campaignStatusLabel("failed")).toBe("Failed");
    expect(campaignStatusBadgeTone("failed")).toBe("critical");
    expect(campaignStatusBadgeTone("remaining")).toBe("caution");
  });
});
