/**
 * Prisma access for Node (singleton) and Cloudflare Workers (request-scoped).
 *
 * Workers cannot reuse a TCP socket across request I/O contexts. A module-level
 * Pool hangs the next request. Hyperdrive pools at the network edge; each
 * Worker invocation uses max:1 and disconnects after background work settles.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { PrismaClient } from "./lib/prisma.server";

declare global {
  // eslint-disable-next-line no-var
  var prismaGlobal: InstanceType<typeof PrismaClient> | undefined;
  // eslint-disable-next-line no-var
  var prismaPoolGlobal: Pool | undefined;
  // eslint-disable-next-line no-var
  var prismaDatasourceUrl: string | undefined;
}

export type PrismaStore = {
  client: InstanceType<typeof PrismaClient>;
  pool: Pool;
};

type PrismaRequestScope = {
  store?: PrismaStore;
  connectionString: string;
};

const prismaRequestScope = new AsyncLocalStorage<PrismaRequestScope>();

function resolveDatasourceUrl(): string | undefined {
  if (
    process.env.CLOUDFLARE_HYPERDRIVE === "1" &&
    process.env.DATABASE_URL?.trim()
  ) {
    return process.env.DATABASE_URL.trim();
  }
  if (
    process.env.PRISMA_USE_DIRECT_URL === "1" &&
    process.env.DIRECT_URL?.trim()
  ) {
    return process.env.DIRECT_URL.trim();
  }
  return (
    process.env.DATABASE_URL?.trim() ||
    process.env.DIRECT_URL?.trim() ||
    undefined
  );
}

function isCloudflareRuntime(): boolean {
  return process.env.RUNTIME_PLATFORM === "cloudflare";
}

function resolveNodePoolMax(): number {
  const parsed = Number(process.env.DB_POOL_MAX);
  if (Number.isFinite(parsed) && parsed >= 1) {
    return Math.min(Math.floor(parsed), 10);
  }
  return 3;
}

/**
 * Detect transient Postgres / Prisma connection saturation or pool checkout timeouts
 * (e.g. P2037, P1001, P1002, P2024, SQLSTATE 53300 too_many_connections).
 */
export function isTransientDbSaturationError(error: unknown): boolean {
  if (!error) return false;
  const code =
    typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  if (
    code === "P2037" ||
    code === "P1001" ||
    code === "P1002" ||
    code === "P1008" ||
    code === "P2024" ||
    code === "53300" ||
    code === "57P03"
  ) {
    return true;
  }
  const message =
    error instanceof Error ? error.message : String(error ?? "");
  return /too many database connections|remaining connection slots are reserved|sorry, too many clients|timeout expired|connection terminated unexpectedly|timed out fetching a new connection/i.test(
    message,
  );
}

/**
 * Bounded jittered backoff for transient DB connection saturation.
 */
export async function withDbSaturationRetry<T>(
  fn: () => Promise<T>,
  options?: {
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
  },
): Promise<T> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
  const baseDelayMs = Math.max(50, options?.baseDelayMs ?? 250);
  const maxDelayMs = Math.max(baseDelayMs, options?.maxDelayMs ?? 3_000);
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (!isTransientDbSaturationError(error) || attempt >= maxAttempts) {
        throw error;
      }
      const jitter = Math.floor(Math.random() * 150);
      const waitMs = Math.min(
        maxDelayMs,
        baseDelayMs * 2 ** (attempt - 1) + jitter,
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  throw lastError;
}

/**
 * Build Prisma + pg Pool.
 * Worker→Hyperdrive must use ssl:false (TLS is Hyperdrive→origin).
 */
export function createPrismaClient(connectionString: string): PrismaStore {
  const log =
    process.env.NODE_ENV === "development"
      ? (["error", "warn"] as const)
      : (["error"] as const);

  const isCf = isCloudflareRuntime();
  // Avoid pg interpreting sslmode=require as verify-full when we pass ssl opts.
  const poolUrl = connectionString
    .replace(/([?&])sslmode=[^&]*/gi, "$1")
    .replace(/[?&]$/, "");
  const pool = new Pool({
    connectionString: poolUrl,
    // One socket per Worker invocation; Hyperdrive is the real pool.
    // Bounded Node pool prevents local scripts/tests from exhausting Supabase slots.
    max: isCf ? 1 : resolveNodePoolMax(),
    // Bounded wait — never hang an isolate on a stuck checkout.
    connectionTimeoutMillis: isCf ? 5_000 : 5_000,
    idleTimeoutMillis: isCf ? 5_000 : 15_000,
    allowExitOnIdle: !isCf,
    // Worker→Hyperdrive must not TLS. Node→Supabase needs TLS without CA verify.
    ssl: isCf ? false : { rejectUnauthorized: false },
  });
  const adapter = new PrismaPg(pool);
  const client = new PrismaClient({ adapter, log: [...log] });
  return { client, pool };
}

export function resolveWorkerDatasourceUrl(): string {
  const connectionString = resolveDatasourceUrl();
  if (!connectionString) {
    throw new Error(
      isCloudflareRuntime()
        ? "DATABASE_URL / Hyperdrive binding missing after applyWorkerEnv"
        : "DATABASE_URL is not set",
    );
  }
  return connectionString;
}

export async function disposePrismaStore(store: PrismaStore): Promise<void> {
  await store.client.$disconnect().catch(() => undefined);
  await store.pool.end().catch(() => undefined);
}

/**
 * Run `fn` with a request-scoped Prisma client (Cloudflare Workers).
 * Creates the client lazily on first getPrismaClient() inside `fn`.
 */
export function runWithRequestPrisma<T>(fn: () => Promise<T>): Promise<T> {
  const connectionString = resolveWorkerDatasourceUrl();
  const scope: PrismaRequestScope = { connectionString };
  return prismaRequestScope.run(scope, fn);
}

/** Snapshot current request-scoped store for waitUntil disposal. */
export function takeRequestPrismaStore(): PrismaStore | null {
  const scope = prismaRequestScope.getStore();
  if (!scope?.store) return null;
  const store = scope.store;
  scope.store = undefined;
  return store;
}

/**
 * Lazy PrismaClient.
 * - Cloudflare + ALS scope → one client per invocation
 * - Node / tests → process singleton
 */
export function getPrismaClient(): InstanceType<typeof PrismaClient> {
  const connectionString = resolveWorkerDatasourceUrl();
  const scope = prismaRequestScope.getStore();

  if (scope) {
    if (scope.store && scope.connectionString === connectionString) {
      return scope.store.client;
    }
    if (scope.store) {
      void disposePrismaStore(scope.store);
      scope.store = undefined;
    }
    scope.connectionString = connectionString;
    scope.store = createPrismaClient(connectionString);
    return scope.store.client;
  }

  // Outside a Worker request scope (Node scripts, Vitest, accidental CF path).
  if (
    global.prismaGlobal &&
    global.prismaDatasourceUrl === connectionString
  ) {
    return global.prismaGlobal;
  }

  if (global.prismaGlobal) {
    void global.prismaGlobal.$disconnect().catch(() => undefined);
    void global.prismaPoolGlobal?.end().catch(() => undefined);
  }

  const { client, pool } = createPrismaClient(connectionString);
  global.prismaGlobal = client;
  global.prismaPoolGlobal = pool;
  global.prismaDatasourceUrl = connectionString;
  return client;
}

export function initDb(): InstanceType<typeof PrismaClient> {
  return getPrismaClient();
}

/** @deprecated Prefer takeRequestPrismaStore — clears the Node singleton. */
export function takePrismaStore(): PrismaStore | null {
  const scoped = takeRequestPrismaStore();
  if (scoped) return scoped;
  if (!global.prismaGlobal || !global.prismaPoolGlobal) return null;
  const store = {
    client: global.prismaGlobal,
    pool: global.prismaPoolGlobal,
  };
  global.prismaGlobal = undefined;
  global.prismaPoolGlobal = undefined;
  global.prismaDatasourceUrl = undefined;
  return store;
}

export function resetPrismaClient(): void {
  const scope = prismaRequestScope.getStore();
  if (scope?.store) {
    void disposePrismaStore(scope.store);
    scope.store = undefined;
  }
  void global.prismaGlobal?.$disconnect().catch(() => undefined);
  void global.prismaPoolGlobal?.end().catch(() => undefined);
  global.prismaGlobal = undefined;
  global.prismaPoolGlobal = undefined;
  global.prismaDatasourceUrl = undefined;
}

export default new Proxy({} as InstanceType<typeof PrismaClient>, {
  get(_target, prop) {
    const client = getPrismaClient();
    const value = Reflect.get(client as object, prop, client);
    return typeof value === "function"
      ? (value as (...args: unknown[]) => unknown).bind(client)
      : value;
  },
});

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    resetPrismaClient();
  });
}
