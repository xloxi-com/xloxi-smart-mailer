/**
 * One-time Cloudflare scheduler smoke test (allowlisted recipient only).
 *
 * Active only while SMOKE_TEST_EXPIRES_AT is in the future and email +
 * idempotency key are set. Uses a DurableLock so the same key never tags twice.
 * Does not reset product history or touch other subscribers.
 */
import prisma from "../db.server";
import { logger } from "../lib/logging.server";
import { MarketingConsentState } from "../lib/prisma.server";
import { tryDurableLock } from "./job-queue.server";
import type { DueSubscriberRow } from "./schedule-audience.server";

export type SmokeTestConfig = {
  email: string;
  expiresAt: Date;
  idempotencyKey: string;
};

const SMOKE_LOCK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function readSmokeTestConfig(
  env: NodeJS.ProcessEnv = process.env,
): SmokeTestConfig | null {
  const email = env.SMOKE_TEST_EMAIL?.trim().toLowerCase() ?? "";
  const expiresRaw = env.SMOKE_TEST_EXPIRES_AT?.trim() ?? "";
  const idempotencyKey = env.SMOKE_TEST_IDEM_KEY?.trim() ?? "";
  if (!email || !expiresRaw || !idempotencyKey) return null;
  if (!email.includes("@")) return null;
  const expiresAt = new Date(expiresRaw);
  if (Number.isNaN(expiresAt.getTime())) return null;
  return { email, expiresAt, idempotencyKey };
}

export function isSmokeTestActive(
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): SmokeTestConfig | null {
  const config = readSmokeTestConfig(env);
  if (!config) return null;
  if (now.getTime() >= config.expiresAt.getTime()) {
    logger.info("scheduler_smoke_expired", {
      expiresAt: config.expiresAt.toISOString(),
    });
    return null;
  }
  return config;
}

export function smokeLockId(idempotencyKey: string): string {
  return `smoke-idem:${idempotencyKey}`;
}

/**
 * Claim the one-time smoke lock. Returns false if this key already ran.
 */
export async function claimSmokeIdempotency(
  config: SmokeTestConfig,
): Promise<boolean> {
  const claimed = await tryDurableLock({
    lockId: smokeLockId(config.idempotencyKey),
    owner: "smoke-once",
    ttlMs: SMOKE_LOCK_TTL_MS,
  });
  if (!claimed) {
    logger.warn("scheduler_smoke_idempotency_blocked", {
      key: config.idempotencyKey,
    });
  }
  return claimed;
}

export async function fetchSmokeAllowlistedSubscriber(options: {
  shopId: string;
  email: string;
}): Promise<DueSubscriberRow | null> {
  const rows = await prisma.$queryRaw<DueSubscriberRow[]>`
    SELECT id, "shopifyCustomerGid", "nextEmailAt"
    FROM "Subscriber"
    WHERE "shopId" = ${options.shopId}
      AND lower(email) = ${options.email.toLowerCase()}
      AND "deletedAt" IS NULL
      AND eligible = true
      AND "isSuppressed" = false
      AND paused = false
      AND "marketingConsentState" = ${MarketingConsentState.SUBSCRIBED}
      AND "pendingBatchId" IS NULL
    LIMIT 1
  `;
  return rows[0] ?? null;
}

export async function isSmokeAllowlistedCustomer(options: {
  shopId: string;
  customerGid: string;
  email: string;
}): Promise<boolean> {
  const row = await prisma.subscriber.findFirst({
    where: {
      shopId: options.shopId,
      shopifyCustomerGid: options.customerGid,
      deletedAt: null,
    },
    select: { email: true },
  });
  if (!row?.email) return false;
  return row.email.trim().toLowerCase() === options.email.toLowerCase();
}

export function smokeHealthSnapshot(now: Date = new Date()): {
  smokeTestActive: boolean;
  smokeTestExpiresAt: string | null;
} {
  const active = isSmokeTestActive(now);
  return {
    smokeTestActive: active != null,
    smokeTestExpiresAt: active?.expiresAt.toISOString() ?? null,
  };
}
