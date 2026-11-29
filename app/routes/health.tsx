/**
 * Liveness probe — no auth, no database.
 * Cloudflare Workers / load balancers: GET /health
 */
export const loader = async () => {
  return Response.json(
    {
      status: "ok",
      service: "xloxi-smart-mailer",
      platform: process.env.RUNTIME_PLATFORM ?? "node",
      schedulerEnabled: process.env.SCHEDULER_ENABLED === "true",
      emailSendingEnabled: process.env.EMAIL_SENDING_ENABLED === "true",
      time: new Date().toISOString(),
    },
    {
      headers: {
        "cache-control": "no-store",
      },
    },
  );
};
