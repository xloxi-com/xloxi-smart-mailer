/**
 * Readiness probe — reuses the request-scoped Prisma + Hyperdrive store so
 * readiness checks never leak extra unpooled TCP sockets against Supabase.
 */
import prisma, { withDbSaturationRetry } from "../db.server";
import { logger } from "../lib/logging.server";

const READY_TIMEOUT_MS = 10_000;

export const loader = async () => {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    return Response.json(
      { status: "not_ready", database: "error", reason: "no_url" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }

  try {
    await Promise.race([
      withDbSaturationRetry(
        () => prisma.$queryRaw`SELECT 1`,
        { maxAttempts: 2, baseDelayMs: 200, maxDelayMs: 800 },
      ),
      new Promise((_, reject) => {
        setTimeout(
          () => reject(new Error("health_ready_timeout")),
          READY_TIMEOUT_MS,
        );
      }),
    ]);
    return Response.json(
      {
        status: "ready",
        database: "ok",
        hyperdrive: process.env.CLOUDFLARE_HYPERDRIVE === "1",
        time: new Date().toISOString(),
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    logger.error("health_ready_failed", {
      name: error instanceof Error ? error.name : "unknown",
      message: error instanceof Error ? error.message.slice(0, 200) : "db_error",
      hyperdrive: process.env.CLOUDFLARE_HYPERDRIVE === "1",
    });
    return Response.json(
      {
        status: "not_ready",
        database: "error",
        time: new Date().toISOString(),
      },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
};
