import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authorizeJobsRequest } from "../lib/jobs-auth.server";
import { logger } from "../lib/logging.server";
import { runEmailScheduler } from "../services/scheduler.server";

/** Fluid compute: Hobby max 300s; keep ticks short and self-chain for scale. */
export const maxDuration = 300;

/**
 * Mon/Thu schedule ticker (Vercel cron + self-chain continuations).
 * Authenticate with JOBS_SHARED_SECRET / CRON_SECRET.
 */
async function run(request: Request) {
  if (!authorizeJobsRequest(request)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const result = await runEmailScheduler({
    requestUrl: request.url,
  });
  logger.info("api_jobs_scheduler", {
    locked: result.locked,
    reserved: result.metrics.accepted,
    workerId: result.workerId,
    continue: result.continueUrls.length,
  });
  return Response.json(result);
}

export const loader = async ({ request }: LoaderFunctionArgs) => run(request);
export const action = async ({ request }: ActionFunctionArgs) => run(request);
