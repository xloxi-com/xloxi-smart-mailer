/**
 * Request-scoped Cloudflare ExecutionContext + background waitUntil tracking.
 * Uses AsyncLocalStorage so concurrent Workers requests cannot clobber each other.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { CloudflareWorkerEnv } from "./cloudflare-env.server";

export type WorkerRequestScope = {
  ctx: ExecutionContext;
  env?: CloudflareWorkerEnv;
  /** Request-scoped Shopify app instance so concurrent Worker requests never clobber a global singleton. */
  shopifyApp?: unknown;
  /** Background tasks registered during this invocation (webhook drain, etc.). */
  background: Promise<unknown>[];
};

const requestScope = new AsyncLocalStorage<WorkerRequestScope>();

/** @deprecated Prefer runWithWorkerRequest — kept for tests that set ctx only. */
let legacyContext: ExecutionContext | null = null;

export function setExecutionContext(ctx: ExecutionContext | null): void {
  legacyContext = ctx;
}

export function getExecutionContext(): ExecutionContext | null {
  return requestScope.getStore()?.ctx ?? legacyContext;
}

export function getWorkerRequestScope(): WorkerRequestScope | undefined {
  return requestScope.getStore();
}

export function getWorkerEnv(): CloudflareWorkerEnv | undefined {
  return requestScope.getStore()?.env;
}

/**
 * Run `fn` with an isolated ExecutionContext for this invocation.
 * Background work scheduled inside is tracked so callers can wait before
 * disposing request-scoped resources (Prisma).
 */
export function runWithWorkerRequest<T>(
  ctx: ExecutionContext,
  fn: () => Promise<T>,
  env?: CloudflareWorkerEnv,
): Promise<T> {
  const scope: WorkerRequestScope = { ctx, env, background: [] };
  return requestScope.run(scope, fn);
}

/**
 * Keep work alive after the HTTP response / queue ack returns.
 * Falls back to fire-and-forget outside Workers (tests / Node scripts).
 */
export function scheduleBackground(work: Promise<unknown>): void {
  const scope = requestScope.getStore();
  if (scope) {
    scope.background.push(work);
    scope.ctx.waitUntil(work);
    return;
  }
  if (legacyContext) {
    legacyContext.waitUntil(work);
    return;
  }
  void work.catch(() => {
    // Caller should already log; swallow unhandled rejection in fallback.
  });
}

/** Settle all background tasks registered in the current request scope. */
export async function waitForRequestBackground(): Promise<void> {
  const scope = requestScope.getStore();
  if (!scope || scope.background.length === 0) return;
  await Promise.allSettled(scope.background);
}
