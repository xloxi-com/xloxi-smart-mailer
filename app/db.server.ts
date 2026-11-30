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
  const isDev = process.env.NODE_ENV !== "production";
  if (
    process.env.CLOUDFLARE_HYPERDRIVE === "1" &&
    process.env.DATABASE_URL?.trim()
  ) {
    return process.env.DATABASE_URL.trim();
  }
  if (isDev && process.env.DIRECT_URL?.trim()) {
    return process.env.DIRECT_URL.trim();
  }
  return process.env.DATABASE_URL?.trim() || undefined;
}

function isCloudflareRuntime(): boolean {
  return process.env.RUNTIME_PLATFORM === "cloudflare";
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
    max: isCf ? 1 : 10,
    // Bounded wait — never hang an isolate on a stuck checkout.
    connectionTimeoutMillis: isCf ? 4_000 : 5_000,
    idleTimeoutMillis: isCf ? 10_000 : 30_000,
    allowExitOnIdle: false,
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
