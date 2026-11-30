import { describe, expect, it, vi } from "vitest";
import {
  getExecutionContext,
  runWithWorkerRequest,
  scheduleBackground,
  waitForRequestBackground,
} from "./execution-context.server";

function mockCtx() {
  const waitUntil = vi.fn((p: Promise<unknown>) => p);
  return { waitUntil } as unknown as ExecutionContext & {
    waitUntil: ReturnType<typeof vi.fn>;
  };
}

describe("Worker request execution context", () => {
  it("isolates concurrent AsyncLocalStorage scopes", async () => {
    const a = mockCtx();
    const b = mockCtx();
    const seen: ExecutionContext[] = [];

    await Promise.all([
      runWithWorkerRequest(a, async () => {
        await new Promise((r) => setTimeout(r, 20));
        seen.push(getExecutionContext()!);
      }),
      runWithWorkerRequest(b, async () => {
        await new Promise((r) => setTimeout(r, 5));
        seen.push(getExecutionContext()!);
      }),
    ]);

    expect(seen).toContain(a);
    expect(seen).toContain(b);
    expect(new Set(seen).size).toBe(2);
  });

  it("keeps background work registered until waitForRequestBackground", async () => {
    const ctx = mockCtx();
    let finished = false;

    await runWithWorkerRequest(ctx, async () => {
      scheduleBackground(
        (async () => {
          await new Promise((r) => setTimeout(r, 30));
          finished = true;
        })(),
      );
      expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
      expect(finished).toBe(false);
      await waitForRequestBackground();
      expect(finished).toBe(true);
    });
  });
});
