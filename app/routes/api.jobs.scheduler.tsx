import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authorizeJobsRequest } from "../lib/jobs-auth.server";
import { logger } from "../lib/logging.server";
import { runEmailScheduler } from "../services/scheduler.server";

/**
 * Manual / HTTP schedule ticker (ops + Vercel rollback path).
 * On Cloudflare, Cron + Queues are the primary path; this remains for recovery.
 * Authenticate with JOBS_SHARED_SECRET / CRON_SECRET.
 *
 * Dual-scheduler guard: when RUNTIME_PLATFORM=cloudflare and
 * SCHEDULER_ENABLED!=true, refuse so Vercel and CF never both drive live ticks.
 */
async function run(request: Request) {
  if (!authorizeJobsRequest(request)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  if (
    process.env.RUNTIME_PLATFORM === "cloudflare" &&
    process.env.SCHEDULER_ENABLED !== "true" &&
    request.headers.get("x-xloxi-scheduler-force") !== "1"
  ) {
    return Response.json(
      {
        skipped: true,
        reason: "scheduler_disabled_on_cloudflare_staging",
      },
      { status: 200 },
    );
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
