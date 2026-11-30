/**
 * Cloudflare Workers entry — React Router SSR + Cron + Queues.
 * Production Worker: xloxi-smart-mailer (Free Plan).
 */
import { createRequestHandler } from "react-router";
import {
  applyWorkerEnv,
  type CloudflareWorkerEnv,
} from "../app/lib/cloudflare-env.server";
import {
  disposePrismaStore,
  resetPrismaClient,
  takePrismaStore,
} from "../app/db.server";
import { resetShopifyApp } from "../app/shopify.server";
import { setExecutionContext } from "../app/lib/execution-context.server";
import {
  handleSchedulerQueueBatch,
  handleSchedulerCron,
  type SchedulerQueueMessage,
} from "../app/jobs/scheduler-queue.server";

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

function beginRequest(): void {
  // Drop any Pool left over from a prior canceled request in this isolate.
  resetPrismaClient();
  resetShopifyApp();
}

function endRequest(ctx: ExecutionContext): void {
  const store = takePrismaStore();
  resetShopifyApp();
  if (store) {
    ctx.waitUntil(disposePrismaStore(store));
  }
}

export default {
  async fetch(request, env, ctx) {
    applyWorkerEnv(env);
    setExecutionContext(ctx);
    beginRequest();
    try {
      return await requestHandler(request, {
        cloudflare: { env, ctx },
      });
    } catch (error) {
      console.error(
        "worker_fetch_error",
        error instanceof Error ? error.message : "unknown",
      );
      throw error;
    } finally {
      setExecutionContext(null);
      endRequest(ctx);
    }
  },

  /**
   * Monday/Thursday 14:00 UTC (`0 14 * * MON,THU`) — enqueue a durable
   * scheduler tick (no bulk send). JS still uses getUTCDay 1=Monday, 4=Thursday.
   * No-ops while SCHEDULER_ENABLED !== "true".
   */
  async scheduled(controller, env, ctx) {
    applyWorkerEnv(env);
    setExecutionContext(ctx);
    beginRequest();
    try {
      ctx.waitUntil(
        (async () => {
          try {
            await handleSchedulerCron(env, {
              cron: controller.cron,
              scheduledTime: controller.scheduledTime,
            });
          } finally {
            endRequest(ctx);
          }
        })(),
      );
    } finally {
      setExecutionContext(null);
    }
  },

  async queue(batch, env, ctx) {
    applyWorkerEnv(env);
    setExecutionContext(ctx);
    beginRequest();
    try {
      await handleSchedulerQueueBatch(
        batch as MessageBatch<SchedulerQueueMessage>,
        env,
        ctx,
      );
    } finally {
      setExecutionContext(null);
      endRequest(ctx);
    }
  },
} satisfies ExportedHandler<CloudflareWorkerEnv, SchedulerQueueMessage>;
