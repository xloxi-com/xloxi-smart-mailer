/**
 * Copy Worker bindings/secrets onto process.env for existing Shopify/Prisma code.
 * Hyperdrive supplies the pooled Postgres URL (preserves production Supabase data).
 */

export type CloudflareWorkerEnv = {
  HYPERDRIVE?: { connectionString: string };
  SCHEDULER_QUEUE?: Queue;
  WEBHOOK_QUEUE?: Queue;
  // Secrets / vars (string bindings)
  DATABASE_URL?: string;
  DIRECT_URL?: string;
  SHOPIFY_API_KEY?: string;
  SHOPIFY_API_SECRET?: string;
  SHOPIFY_APP_URL?: string;
  SCOPES?: string;
  SHOP_CUSTOM_DOMAIN?: string;
  JOBS_SHARED_SECRET?: string;
  CRON_SECRET?: string;
  UNSUBSCRIBE_SIGNING_SECRET?: string;
  EMAIL_SENDING_ENABLED?: string;
  EMAIL_PROVIDER?: string;
  EMAIL_PROVIDER_APPROVED?: string;
  SCHEDULER_PLATFORM?: string;
  /** Must be "true" for Cron/Queue scheduler to run (staging default: unset/false). */
  SCHEDULER_ENABLED?: string;
  /** Temporary one-customer smoke test (auto-expires via SMOKE_TEST_EXPIRES_AT). */
  SMOKE_TEST_EMAIL?: string;
  SMOKE_TEST_EXPIRES_AT?: string;
  SMOKE_TEST_IDEM_KEY?: string;
  NODE_ENV?: string;
  [key: string]: unknown;
};

const STRING_KEYS = [
  "DATABASE_URL",
  "DIRECT_URL",
  "SHOPIFY_API_KEY",
  "SHOPIFY_API_SECRET",
  "SHOPIFY_APP_URL",
  "SCOPES",
  "SHOP_CUSTOM_DOMAIN",
  "JOBS_SHARED_SECRET",
  "CRON_SECRET",
  "UNSUBSCRIBE_SIGNING_SECRET",
  "EMAIL_SENDING_ENABLED",
  "EMAIL_PROVIDER",
  "EMAIL_PROVIDER_APPROVED",
  "SCHEDULER_PLATFORM",
  "SCHEDULER_ENABLED",
  "SMOKE_TEST_EMAIL",
  "SMOKE_TEST_EXPIRES_AT",
  "SMOKE_TEST_IDEM_KEY",
  "NODE_ENV",
] as const;

export function applyWorkerEnv(env: CloudflareWorkerEnv): void {
  // Wrangler-generated ProcessEnv uses literal unions (e.g. SCHEDULER_PLATFORM);
  // cast so runtime secret/var copies type-check cleanly.
  const procEnv = process.env as Record<string, string | undefined>;
  for (const key of STRING_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value.length > 0) {
      procEnv[key] = value;
    }
  }

  // Prefer Hyperdrive connection string for Prisma on Workers.
  const hyperdriveUrl = env.HYPERDRIVE?.connectionString?.trim();
  if (hyperdriveUrl) {
    procEnv.DATABASE_URL = hyperdriveUrl;
    procEnv.CLOUDFLARE_HYPERDRIVE = "1";
  }

  procEnv.RUNTIME_PLATFORM = "cloudflare";
}

export function isSchedulerEnabled(env?: CloudflareWorkerEnv): boolean {
  const flag =
    env?.SCHEDULER_ENABLED?.trim() ||
    process.env.SCHEDULER_ENABLED?.trim() ||
    "";
  return flag === "true";
}
