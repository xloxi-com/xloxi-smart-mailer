import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { drainWebhookEventsOnce } from "../jobs/webhook-queue.server";
import { getWorkerEnv } from "../lib/execution-context.server";
import { authorizeJobsRequest } from "../lib/jobs-auth.server";
import { logger } from "../lib/logging.server";
import { drainStaleWebhookBacklog } from "../services/webhook-backlog.server";

/** Fluid compute / ops endpoint. */
export const maxDuration = 300;

/**
 * Internal worker tick for durable webhook jobs.
 * Protect with JOBS_SHARED_SECRET / Cloud Scheduler OIDC.
 */
async function run(request: Request) {
  if (!authorizeJobsRequest(request)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  // Clear stuck >2h backlog first (no Flow / no emails) so the tick focuses on live work.
  const drained = await drainStaleWebhookBacklog({
    olderThanMs: 2 * 60 * 60 * 1000,
  });
  const result = await drainWebhookEventsOnce({
    queue: getWorkerEnv()?.WEBHOOK_QUEUE,
    leaseOwner: "api.jobs.webhooks",
    batchSize: 25,
    concurrency: 2,
  });
  logger.info("webhook_worker_tick", { ...result, ...drained });
  return Response.json({ ...result, ...drained });
}

export const loader = async ({ request }: LoaderFunctionArgs) => run(request);
export const action = async ({ request }: ActionFunctionArgs) => run(request);
