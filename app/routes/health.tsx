/**
 * Liveness probe — no auth, no database.
 * Cloudflare Workers / load balancers: GET /health
 */
import { smokeHealthSnapshot } from "../services/scheduler-smoke.server";

export const loader = async () => {
  const smoke = smokeHealthSnapshot();
  return Response.json(
    {
      status: "ok",
      service: "xloxi-smart-mailer",
      platform: process.env.RUNTIME_PLATFORM ?? "node",
      schedulerEnabled: process.env.SCHEDULER_ENABLED === "true",
      emailSendingEnabled: process.env.EMAIL_SENDING_ENABLED === "true",
      smokeTestActive: smoke.smokeTestActive,
      smokeTestExpiresAt: smoke.smokeTestExpiresAt,
      time: new Date().toISOString(),
    },
    {
      headers: {
        "cache-control": "no-store",
      },
    },
  );
};
