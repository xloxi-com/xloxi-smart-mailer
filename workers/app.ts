/**
 * Cloudflare Workers entry — React Router SSR + Cron + Queues.
 * Staging Worker: xloxi-smart-mailer-staging (Free Plan).
 */
import { createRequestHandler } from "react-router";
import {
  applyWorkerEnv,
  type CloudflareWorkerEnv,
} from "../app/lib/cloudflare-env.server";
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

export default {
  async fetch(request, env, ctx) {
    applyWorkerEnv(env);
    setExecutionContext(ctx);
    try {
      return await requestHandler(request, {
        cloudflare: { env, ctx },
      });
    } finally {
      setExecutionContext(null);
    }
  },

  /**
   * Mon/Thu 14:00 UTC — enqueue a durable scheduler tick (no bulk send).
   * No-ops while SCHEDULER_ENABLED !== "true" (staging safety).
   */
  async scheduled(controller, env, ctx) {
    applyWorkerEnv(env);
    setExecutionContext(ctx);
    try {
      ctx.waitUntil(
        handleSchedulerCron(env, {
          cron: controller.cron,
          scheduledTime: controller.scheduledTime,
        }),
      );
    } finally {
      setExecutionContext(null);
    }
  },

  async queue(batch, env, ctx) {
    applyWorkerEnv(env);
    setExecutionContext(ctx);
    try {
      await handleSchedulerQueueBatch(
        batch as MessageBatch<SchedulerQueueMessage>,
        env,
        ctx,
      );
    } finally {
      setExecutionContext(null);
    }
  },
} satisfies ExportedHandler<CloudflareWorkerEnv, SchedulerQueueMessage>;
