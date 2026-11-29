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
 */
export function createPrismaClient(
  connectionString: string,
): { client: InstanceType<typeof PrismaClient>; pool: Pool } {
  const log =
    process.env.NODE_ENV === "development"
      ? (["error", "warn"] as const)
      : (["error"] as const);

  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 8_000,
    idleTimeoutMillis: 5_000,
    allowExitOnIdle: true,
    ssl: false,
  });
  const adapter = new PrismaPg(pool);
  const client = new PrismaClient({ adapter, log: [...log] });
  return { client, pool };
}

/**
 * Real PrismaClient for the current isolate (not a Proxy).
 * Must run after applyWorkerEnv so Hyperdrive URL is on process.env.
 */
export function getPrismaClient(): InstanceType<typeof PrismaClient> {
  const connectionString = resolveDatasourceUrl();
  if (!connectionString) {
    throw new Error(
      process.env.RUNTIME_PLATFORM === "cloudflare"
        ? "DATABASE_URL / Hyperdrive binding missing after applyWorkerEnv"
        : "DATABASE_URL is not set",
    );
  }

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

/** Default export — real client (lazy). Avoid Proxy so tagged `$queryRaw` keeps correct `this`. */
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
    void global.prismaGlobal?.$disconnect();
    void global.prismaPoolGlobal?.end();
    global.prismaGlobal = undefined;
    global.prismaPoolGlobal = undefined;
    global.prismaDatasourceUrl = undefined;
  });
}
