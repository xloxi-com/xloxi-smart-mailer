/**
 * Platform-agnostic background continuation (Cloudflare ctx.waitUntil).
 * Replaces @vercel/functions waitUntil for Workers Free Plan.
 */

let activeContext: ExecutionContext | null = null;

export function setExecutionContext(ctx: ExecutionContext | null): void {
  activeContext = ctx;
}

export function getExecutionContext(): ExecutionContext | null {
  return activeContext;
}

/**
 * Keep work alive after the HTTP response / queue ack returns.
 * Falls back to fire-and-forget outside Workers (tests / Node scripts).
 */
export function scheduleBackground(work: Promise<unknown>): void {
  if (activeContext) {
    activeContext.waitUntil(work);
    return;
  }
  void work.catch(() => {
    // Caller should already log; swallow unhandled rejection in fallback.
  });
}
