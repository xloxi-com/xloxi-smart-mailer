/**
 * Session-storage probe — same getPrismaClient path as Shopify session storage.
 */
import { getPrismaClient } from "../db.server";
import { logger } from "../lib/logging.server";

const TIMEOUT_MS = 8_000;

export const loader = async () => {
  const started = Date.now();
  try {
    const prisma = getPrismaClient();
    const raw = await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("raw_timeout")), TIMEOUT_MS);
      }),
    ]);
    void raw;
    const count = await Promise.race([
      prisma.session.count(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("session_count_timeout")), TIMEOUT_MS);
      }),
    ]);
    return Response.json(
      {
        status: "ok",
        sessions: count,
        ms: Date.now() - started,
        hyperdrive: process.env.CLOUDFLARE_HYPERDRIVE === "1",
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    logger.error("health_session_failed", {
      message: error instanceof Error ? error.message.slice(0, 200) : "error",
      ms: Date.now() - started,
    });
    return Response.json(
      {
        status: "error",
        ms: Date.now() - started,
        message: error instanceof Error ? error.message.slice(0, 80) : "error",
      },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
};
