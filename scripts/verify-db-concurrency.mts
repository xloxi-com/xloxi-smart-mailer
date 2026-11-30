/**
 * Hammer production /health/ready concurrently to confirm Hyperdrive+Prisma
 * no longer times out under overlapping invocations.
 *
 *   npx tsx scripts/verify-db-concurrency.mts
 */
const BASE =
  process.env.APP_URL?.replace(/\/$/, "") ||
  "https://xloxi-smart-mailer.nirojannirojan68.workers.dev";
const PARALLEL = Number(process.env.CONCURRENCY ?? 8);
const ROUNDS = Number(process.env.ROUNDS ?? 3);

async function probe(path: string): Promise<{ ok: boolean; status: number; ms: number; body: string }> {
  const started = Date.now();
  try {
    const res = await fetch(`${BASE}${path}`, { cache: "no-store" });
    const body = await res.text();
    return { ok: res.ok, status: res.status, ms: Date.now() - started, body };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      ms: Date.now() - started,
      body: error instanceof Error ? error.message : "fetch_failed",
    };
  }
}

const summary = {
  base: BASE,
  parallel: PARALLEL,
  rounds: ROUNDS,
  readyOk: 0,
  readyFail: 0,
  healthOk: 0,
  healthFail: 0,
  failures: [] as Array<{ path: string; status: number; body: string }>,
};

for (let round = 0; round < ROUNDS; round++) {
  const batch = await Promise.all(
    Array.from({ length: PARALLEL }, async (_, i) => {
      const path = i % 2 === 0 ? "/health/ready" : "/health";
      const result = await probe(path);
      return { path, ...result };
    }),
  );
  for (const r of batch) {
    if (r.path === "/health/ready") {
      if (r.ok && r.body.includes('"database":"ok"')) summary.readyOk += 1;
      else {
        summary.readyFail += 1;
        summary.failures.push({
          path: r.path,
          status: r.status,
          body: r.body.slice(0, 200),
        });
      }
    } else {
      if (r.ok && r.body.includes('"status":"ok"')) summary.healthOk += 1;
      else {
        summary.healthFail += 1;
        summary.failures.push({
          path: r.path,
          status: r.status,
          body: r.body.slice(0, 200),
        });
      }
    }
  }
}

console.log(JSON.stringify(summary, null, 2));
if (summary.readyFail > 0 || summary.healthFail > 0) process.exit(1);
