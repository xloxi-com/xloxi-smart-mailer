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

function resolveDatasourceUrl(): string | undefined {
  const isDev = process.env.NODE_ENV !== "production";
  if (process.env.CLOUDFLARE_HYPERDRIVE === "1" && process.env.DATABASE_URL?.trim()) {
    return process.env.DATABASE_URL.trim();
  }
  if (isDev && process.env.DIRECT_URL?.trim()) {
    return process.env.DIRECT_URL.trim();
  }
  return process.env.DATABASE_URL?.trim() || undefined;
}

/**
 * Build Prisma + pg Pool.
 * Worker→Hyperdrive must use ssl:false (TLS is Hyperdrive→origin).
 *
 * Do NOT set allowExitOnIdle on Workers — it leaves the Pool unusable for
 * later queries in the same isolate/request after an idle gap.
 */
export function createPrismaClient(
  connectionString: string,
): PrismaStore {
  const log =
    process.env.NODE_ENV === "development"
      ? (["error", "warn"] as const)
      : (["error"] as const);

  const isCf = process.env.RUNTIME_PLATFORM === "cloudflare";
  const pool = new Pool({
    connectionString,
    // Auth is memoized; max:1 matches the proven health.ready pattern.
    max: isCf ? 1 : 10,
    connectionTimeoutMillis: 5_000,
    ssl: false,
  });
  const adapter = new PrismaPg(pool);
  const client = new PrismaClient({ adapter, log: [...log] });
  return { client, pool };
}

export function resolveWorkerDatasourceUrl(): string {
  const connectionString = resolveDatasourceUrl();
  if (!connectionString) {
    throw new Error(
      process.env.RUNTIME_PLATFORM === "cloudflare"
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
 * Lazy PrismaClient. On Workers, create on first use inside the request
 * (same timing as the working health.ready / local session probes).
 */
export function getPrismaClient(): InstanceType<typeof PrismaClient> {
  const connectionString = resolveWorkerDatasourceUrl();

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

/** Snapshot current store for waitUntil disposal (Workers). */
export function takePrismaStore(): PrismaStore | null {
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
