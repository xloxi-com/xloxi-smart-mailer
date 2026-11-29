/**
 * Readiness probe — Prisma + Hyperdrive (ssl:false Worker→Hyperdrive).
 * Verified pattern on Cloudflare Free Workers + Supabase origin.
 */
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { PrismaClient } from "../lib/prisma.server";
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

  // Always disable TLS on the Worker→Hyperdrive hop (Hyperdrive TLS to Supabase).
  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5_000,
    ssl: false,
  });
  const adapter = new PrismaPg(pool);
  const client = new PrismaClient({ adapter, log: ["error"] });

  try {
    await Promise.race([
      client.$queryRaw`SELECT 1`,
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
  } finally {
    await client.$disconnect().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
};
