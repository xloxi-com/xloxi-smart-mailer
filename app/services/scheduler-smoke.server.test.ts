import { afterEach, describe, expect, it } from "vitest";
import {
  isSmokeTestActive,
  readSmokeTestConfig,
  smokeLockId,
} from "./scheduler-smoke.server";

describe("scheduler smoke config", () => {
  const prev = { ...process.env };

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in prev)) Reflect.deleteProperty(process.env, key);
    }
    Object.assign(process.env, prev);
  });

  it("reads a valid allowlisted smoke config", () => {
    process.env.SMOKE_TEST_EMAIL = "buy.daazmo@gmail.com";
    process.env.SMOKE_TEST_EXPIRES_AT = "2099-01-01T00:00:00.000Z";
    process.env.SMOKE_TEST_IDEM_KEY = "cf-smoke-test-1";

    expect(readSmokeTestConfig()).toEqual({
      email: "buy.daazmo@gmail.com",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      idempotencyKey: "cf-smoke-test-1",
    });
    expect(smokeLockId("cf-smoke-test-1")).toBe("smoke-idem:cf-smoke-test-1");
  });

  it("is inactive after expiry", () => {
    process.env.SMOKE_TEST_EMAIL = "buy.daazmo@gmail.com";
    process.env.SMOKE_TEST_EXPIRES_AT = "2020-01-01T00:00:00.000Z";
    process.env.SMOKE_TEST_IDEM_KEY = "cf-smoke-test-expired";

    expect(isSmokeTestActive(new Date("2026-11-29T18:00:00.000Z"))).toBeNull();
  });

  it("is active before expiry", () => {
    process.env.SMOKE_TEST_EMAIL = "buy.daazmo@gmail.com";
    process.env.SMOKE_TEST_EXPIRES_AT = "2026-11-29T19:00:00.000Z";
    process.env.SMOKE_TEST_IDEM_KEY = "cf-smoke-test-active";

    const active = isSmokeTestActive(new Date("2026-11-29T18:40:00.000Z"));
    expect(active?.email).toBe("buy.daazmo@gmail.com");
  });

  it("rejects incomplete config", () => {
    process.env.SMOKE_TEST_EMAIL = "buy.daazmo@gmail.com";
    Reflect.deleteProperty(process.env, "SMOKE_TEST_EXPIRES_AT");
    Reflect.deleteProperty(process.env, "SMOKE_TEST_IDEM_KEY");
    expect(readSmokeTestConfig()).toBeNull();
  });
});
