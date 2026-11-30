import { describe, expect, it } from "vitest";
import { MarketingConsentState } from "../lib/prisma.server";
import {
  decideStuckReadyAction,
  STUCK_READY_ERROR_CODE,
} from "./stuck-ready-recovery.server";

const base = {
  now: new Date("2026-12-01T00:00:00.000Z"),
  flowReadyAt: new Date("2026-11-30T22:00:00.000Z"),
  attemptCount: 0,
  lastErrorCode: null as string | null,
  updatedAt: new Date("2026-11-30T22:00:00.000Z"),
  shopifyPending: "batch-1",
  shopifyProcessed: null as string | null,
  batchId: "batch-1",
  marketingState: "SUBSCRIBED",
  mirrorConsent: MarketingConsentState.SUBSCRIBED,
  isSuppressed: false,
  paused: false,
  eligible: true,
};

describe("decideStuckReadyAction", () => {
  it("reconciles when Shopify already wrote processed == pending", () => {
    expect(
      decideStuckReadyAction({
        ...base,
        shopifyProcessed: "batch-1",
      }),
    ).toEqual({ action: "reconcile" });
  });

  it("pulses aged READY batches that never got processed_batch_id", () => {
    expect(decideStuckReadyAction(base)).toEqual({ action: "pulse" });
  });

  it("skips when not old enough", () => {
    expect(
      decideStuckReadyAction({
        ...base,
        flowReadyAt: new Date("2026-12-01T00:00:00.000Z"),
        updatedAt: new Date("2026-12-01T00:00:00.000Z"),
      }),
    ).toEqual({ action: "skip", reason: "not_old_enough" });
  });

  it("skips pending mismatch to avoid pulsing the wrong batch", () => {
    expect(
      decideStuckReadyAction({
        ...base,
        shopifyPending: "other",
      }),
    ).toEqual({ action: "skip", reason: "pending_mismatch" });
  });

  it("respects cooldown and retry budget after prior pulses", () => {
    expect(
      decideStuckReadyAction({
        ...base,
        attemptCount: 1,
        lastErrorCode: STUCK_READY_ERROR_CODE,
        updatedAt: new Date("2026-11-30T23:55:00.000Z"),
      }),
    ).toEqual({ action: "skip", reason: "cooldown" });

    expect(
      decideStuckReadyAction({
        ...base,
        attemptCount: 3,
        lastErrorCode: STUCK_READY_ERROR_CODE,
        updatedAt: new Date("2026-11-30T20:00:00.000Z"),
      }),
    ).toEqual({ action: "skip", reason: "retries_exhausted" });
  });

  it("skips unsubscribed or ineligible mirrors", () => {
    expect(
      decideStuckReadyAction({
        ...base,
        marketingState: "NOT_SUBSCRIBED",
      }),
    ).toEqual({ action: "skip", reason: "consent_not_subscribed" });

    expect(
      decideStuckReadyAction({
        ...base,
        paused: true,
      }),
    ).toEqual({ action: "skip", reason: "subscriber_ineligible" });
  });
});
