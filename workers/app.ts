/**
 * Cloudflare Workers entry — React Router SSR + Cron + Queues.
 * Production Worker: xloxi-smart-mailer (Free Plan).
 *
 * Each invocation gets an AsyncLocalStorage Prisma client (max:1) and must not
 * clear ExecutionContext before waitUntil background work finishes.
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

async function settleInvocation(ctx: ExecutionContext): Promise<void> {
  try {
    await waitForRequestBackground();
  } finally {
    const store = takeRequestPrismaStore();
    resetShopifyApp();
    if (store) {
      ctx.waitUntil(disposePrismaStore(store));
    }
  }
}

function runInvocation<T>(
  ctx: ExecutionContext,
  fn: () => Promise<T>,
): Promise<T> {
  return runWithWorkerRequest(ctx, () =>
    runWithRequestPrisma(async () => {
      // Fresh Shopify app so session storage binds to this request's Prisma.
      resetShopifyApp();
      try {
        return await fn();
      } finally {
        await settleInvocation(ctx);
      }
    }),
  );
}

export default {
  async fetch(request, env, ctx) {
    applyWorkerEnv(env);
    try {
      return await runInvocation(ctx, () =>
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
    // Keep ALS + ctx alive for the full cron body (not cleared early).
    ctx.waitUntil(
      runInvocation(ctx, async () => {
        await handleSchedulerCron(env, {
          cron: controller.cron,
          scheduledTime: controller.scheduledTime,
        });
      }),
    );
  },

  async queue(batch, env, ctx) {
    applyWorkerEnv(env);
    await runInvocation(ctx, () =>
      handleSchedulerQueueBatch(
        batch as MessageBatch<SchedulerQueueMessage>,
        env,
        ctx,
      ),
    );
  },
} satisfies ExportedHandler<CloudflareWorkerEnv, SchedulerQueueMessage>;
