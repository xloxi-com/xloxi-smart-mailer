/**
 * Fast webhook ingress: authenticate HMAC → persist durable WebhookEvent →
 * enqueue onto Cloudflare Queue (`WEBHOOK_QUEUE`) → return fast HTTP 200 (< 200ms).
 *
 * Heavy product selection, Shopify Admin GraphQL, and DB transactions run
 * asynchronously in the queue consumer (`app/jobs/webhook-queue.server.ts`).
 * Falls back to `scheduleWebhookProcessing` only when `WEBHOOK_QUEUE` is absent
 * (local Node dev / unit tests).
 */
import { requireWebhookAuth } from "../shopify/auth.server";
import { getWorkerEnv } from "../lib/execution-context.server";
import { logger } from "../lib/logging.server";
import { resolveShopIdFast } from "./shop.server";
import {
  enqueueWebhookEvent,
  readShopifyApiVersion,
  readShopifyTriggeredAt,
  readShopifyWebhookId,
} from "./webhook-events.server";
import { enqueueWebhookIngressWakeup } from "../jobs/webhook-queue.server";
import { scheduleWebhookProcessing } from "../jobs/webhook-processor.server";

export type AcceptWebhookResult =
  | {
      ok: true;
      duplicate: boolean;
      eventId: string | null;
      queued: boolean;
      coalesced: boolean;
    }
  | { ok: false; reason: string };

/**
 * Authenticate (HMAC via authenticate.webhook), persist a durable event,
 * enqueue onto Cloudflare Queue, and return immediately so Shopify receives
 * HTTP 200 well inside its 5-second timeout.
 */
export async function acceptShopifyWebhook(
  request: Request,
  options?: { webhookQueue?: Queue },
): Promise<AcceptWebhookResult> {
  const { shop, topic, payload } = await requireWebhookAuth(request);
  const webhookId = readShopifyWebhookId(request);
  const apiVersion = readShopifyApiVersion(request);
  const triggeredAt = readShopifyTriggeredAt(request);

  const shopId = await resolveShopIdFast(shop);

  const enqueued = await enqueueWebhookEvent({
    shopDomain: shop,
    shopId,
    topic,
    webhookId,
    apiVersion,
    payload,
    triggeredAt,
  });

  const queue = options?.webhookQueue ?? getWorkerEnv()?.WEBHOOK_QUEUE;

  if (enqueued.duplicate) {
    const existing = enqueued.event;
    let queued = false;
    let coalesced = false;
    if (
      existing &&
      (existing.status === "PENDING" ||
        existing.status === "FAILED" ||
        (existing.status === "PROCESSING" &&
          existing.leaseExpiresAt != null &&
          existing.leaseExpiresAt.getTime() <= Date.now()))
    ) {
      const dispatch = await enqueueWebhookIngressWakeup({
        queue,
        shopDomain: shop,
        eventId: existing.id,
        reason: "duplicate_retry",
      });
      queued = dispatch.queued;
      coalesced = dispatch.coalesced;
      if (!dispatch.queued) {
        scheduleWebhookProcessing(existing.id);
      }
    }
    return {
      ok: true,
      duplicate: true,
      eventId: existing?.id ?? null,
      queued,
      coalesced,
    };
  }

  const dispatch = await enqueueWebhookIngressWakeup({
    queue,
    shopDomain: shop,
    eventId: enqueued.event.id,
    reason: "ingress",
  });

  if (!dispatch.queued) {
    scheduleWebhookProcessing(enqueued.event.id);
  }

  logger.info("webhook_accepted", {
    shop,
    topic,
    webhookId: enqueued.event.webhookId,
    eventId: enqueued.event.id,
    resourceGid: enqueued.event.resourceGid,
    queued: dispatch.queued,
    coalesced: dispatch.coalesced,
  });

  return {
    ok: true,
    duplicate: false,
    eventId: enqueued.event.id,
    queued: dispatch.queued,
    coalesced: dispatch.coalesced,
  };
}

/**
 * Route action helper — authenticates, durably enqueues, and immediately returns 200.
 * Invalid HMAC / auth failures propagate as thrown Response from Shopify SDK.
 */
export async function webhookAction(request: Request): Promise<Response> {
  await acceptShopifyWebhook(request);
  return new Response(null, { status: 200 });
}
