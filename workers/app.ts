/**
 * Cloudflare Workers entry — React Router SSR + Cron + Queues (Scheduler, Webhooks & DLQs).
 * Production Worker: xloxi-smart-mailer (Free Plan).
 *
 * - HTTP `fetch` returns immediately (webhook HTTP 200 < 200ms) while background
 *   cleanup settles inside `ctx.waitUntil(...)`.
 * - `queue` and `scheduled` await full background completion before disposing
 *   the request-scoped Prisma client (`max: 1` per invocation over Hyperdrive).
 */
import { createRequestHandler } from "react-router";
import {
  applyWorkerEnv,
  type CloudflareWorkerEnv,
} from "../app/lib/cloudflare-env.server";
import {
  disposePrismaStore,
  runWithRequestPrisma,
  takeRequestPrismaStore,
} from "../app/db.server";
import { resetShopifyApp } from "../app/shopify.server";
import {
  runWithWorkerRequest,
  waitForRequestBackground,
} from "../app/lib/execution-context.server";
import {
  handleSchedulerQueueBatch,
  handleSchedulerCron,
  type SchedulerQueueMessage,
} from "../app/jobs/scheduler-queue.server";
import {
  handleDeadLetterQueueBatch,
  handleWebhookQueueBatch,
  type WebhookQueueMessage,
} from "../app/jobs/webhook-queue.server";

declare module "react-router" {
  interface AppLoadContext {
    cloudflare: {
      env: CloudflareWorkerEnv;
      ctx: ExecutionContext;
    };
  }
}

const requestHandler = createRequestHandler(
  // eslint-disable-next-line import/no-unresolved -- React Router virtual module
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

/**
 * Settle background promises inside `ctx.waitUntil` without delaying the HTTP
 * response (critical so Shopify webhooks return HTTP 200 well under 5 seconds).
 */
function settleHttpInvocation(ctx: ExecutionContext): void {
  ctx.waitUntil(
    (async () => {
      try {
        await waitForRequestBackground();
      } finally {
        const store = takeRequestPrismaStore();
        resetShopifyApp();
        if (store) {
          await disposePrismaStore(store);
        }
      }
    })(),
  );
}

/**
 * Blocking settlement for Cron and Queue consumers so messages are only acked
 * after all work and Prisma pool disposal have completed.
 */
async function settleWorkerInvocation(ctx: ExecutionContext): Promise<void> {
  try {
    await waitForRequestBackground();
  } finally {
    const store = takeRequestPrismaStore();
    resetShopifyApp();
    if (store) {
      const disposePromise = disposePrismaStore(store);
      ctx.waitUntil(disposePromise);
      await disposePromise;
    }
  }
}

function runHttpInvocation<T>(
  ctx: ExecutionContext,
  env: CloudflareWorkerEnv,
  fn: () => Promise<T>,
): Promise<T> {
  return runWithWorkerRequest(
    ctx,
    () =>
      runWithRequestPrisma(async () => {
        resetShopifyApp();
        try {
          return await fn();
        } finally {
          settleHttpInvocation(ctx);
        }
      }),
    env,
  );
}

function runWorkerInvocation<T>(
  ctx: ExecutionContext,
  env: CloudflareWorkerEnv,
  fn: () => Promise<T>,
): Promise<T> {
  return runWithWorkerRequest(
    ctx,
    () =>
      runWithRequestPrisma(async () => {
        resetShopifyApp();
        try {
          return await fn();
        } finally {
          await settleWorkerInvocation(ctx);
        }
      }),
    env,
  );
}

type AnyQueueMessage = SchedulerQueueMessage | WebhookQueueMessage | unknown;

export default {
  async fetch(request, env, ctx) {
    applyWorkerEnv(env);
    try {
      return await runHttpInvocation(ctx, env, () =>
        requestHandler(request, {
          cloudflare: { env, ctx },
        }),
      );
    } catch (error) {
      console.error(
        "worker_fetch_error",
        error instanceof Error ? error.message : "unknown",
      );
      throw error;
    }
  },

  /**
   * Monday/Thursday 14:00 UTC (`0 14 * * MON,THU`) — enqueue a durable
   * scheduler tick (no bulk send). JS still uses getUTCDay 1=Monday, 4=Thursday.
   * No-ops while SCHEDULER_ENABLED !== "true".
   */
  async scheduled(controller, env, ctx) {
    applyWorkerEnv(env);
    ctx.waitUntil(
      runWorkerInvocation(ctx, env, async () => {
        await handleSchedulerCron(env, {
          cron: controller.cron,
          scheduledTime: controller.scheduledTime,
        });
      }),
    );
  },

  async queue(batch, env, ctx) {
    applyWorkerEnv(env);
    await runWorkerInvocation(ctx, env, async () => {
      const queueName = batch.queue.toLowerCase();
      if (queueName.endsWith("-dlq")) {
        await handleDeadLetterQueueBatch(batch);
        return;
      }
      if (queueName.includes("webhook")) {
        await handleWebhookQueueBatch(
          batch as MessageBatch<WebhookQueueMessage>,
          env,
        );
        return;
      }
      await handleSchedulerQueueBatch(
        batch as MessageBatch<SchedulerQueueMessage>,
        env,
        ctx,
      );
    });
  },
} satisfies ExportedHandler<CloudflareWorkerEnv, AnyQueueMessage>;
