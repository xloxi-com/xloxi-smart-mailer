import { describe, expect, it } from "vitest";
import {
  classifyUpcomingExclusion,
  customerDisplayName,
  formatInTimeZone,
  isScheduledForCampaign,
  resolveNextCampaignAt,
  SRI_LANKA_TIMEZONE,
} from "./upcoming-campaign.server";
import { SCHEDULE_HOUR_UTC } from "./consent.server";

describe("resolveNextCampaignAt", () => {
  it("selects Thursday 3 Dec 2026 14:00 UTC from Wednesday 2 Dec", () => {
    const now = new Date("2026-12-02T08:00:00.000Z");
    const next = resolveNextCampaignAt(now);
    expect(next.toISOString()).toBe("2026-12-03T14:00:00.000Z");
    expect(next.getUTCDay()).toBe(4);
    expect(next.getUTCHours()).toBe(SCHEDULE_HOUR_UTC);
  });

  it("keeps the same-day slot when still before 14:00 UTC on Thursday", () => {
    const now = new Date("2026-12-03T10:00:00.000Z");
    expect(resolveNextCampaignAt(now).toISOString()).toBe(
      "2026-12-03T14:00:00.000Z",
    );
  });

  it("moves to next Monday after Thursday 14:00 UTC has started", () => {
    const now = new Date("2026-12-03T14:00:00.000Z");
    expect(resolveNextCampaignAt(now).toISOString()).toBe(
      "2026-12-07T14:00:00.000Z",
    );
  });
});

describe("classifyUpcomingExclusion", () => {
  const campaignAt = new Date("2026-12-03T14:00:00.000Z");
  const base = {
    marketingConsentState: "SUBSCRIBED",
    isSuppressed: false,
    paused: false,
    eligible: true,
    pendingBatchId: null as string | null,
    nextEmailAt: null as Date | null,
    campaignAt,
  };

  it("schedules null nextEmailAt when otherwise eligible", () => {
    expect(classifyUpcomingExclusion(base)).toBeNull();
    expect(isScheduledForCampaign(base)).toBe(true);
  });

  it("schedules nextEmailAt at or before campaign time", () => {
    expect(
      classifyUpcomingExclusion({
        ...base,
        nextEmailAt: new Date("2026-12-03T14:00:00.000Z"),
      }),
    ).toBeNull();
    expect(
      classifyUpcomingExclusion({
        ...base,
        nextEmailAt: new Date("2026-11-30T14:00:00.000Z"),
      }),
    ).toBeNull();
  });

  it("schedules same-day first-send stagger inside the campaign window", () => {
    expect(
      classifyUpcomingExclusion({
        ...base,
        nextEmailAt: new Date("2026-12-03T14:39:00.000Z"),
      }),
    ).toBeNull();
  });

  it("excludes unresolved pending batches", () => {
    expect(
      classifyUpcomingExclusion({
        ...base,
        pendingBatchId: "batch_123",
      }),
    ).toBe("pending_batch");
  });

  it("excludes nextEmailAt on or after the following campaign slot", () => {
    expect(
      classifyUpcomingExclusion({
        ...base,
        nextEmailAt: new Date("2026-12-07T14:00:00.000Z"),
      }),
    ).toBe("not_due_yet");
  });

  it("applies exclusion priority before due-date checks", () => {
    expect(
      classifyUpcomingExclusion({
        ...base,
        marketingConsentState: "NOT_SUBSCRIBED",
        pendingBatchId: "batch",
        nextEmailAt: new Date("2026-12-07T14:00:00.000Z"),
      }),
    ).toBe("not_subscribed");
    expect(
      classifyUpcomingExclusion({
        ...base,
        isSuppressed: true,
        paused: true,
      }),
    ).toBe("suppressed");
    expect(
      classifyUpcomingExclusion({
        ...base,
        paused: true,
        eligible: false,
      }),
    ).toBe("paused");
    expect(
      classifyUpcomingExclusion({
        ...base,
        eligible: false,
      }),
    ).toBe("ineligible");
  });
});

describe("display helpers", () => {
  it("formats Sri Lanka time for the Dec 3 campaign slot", () => {
    const campaignAt = new Date("2026-12-03T14:00:00.000Z");
    const label = formatInTimeZone(campaignAt, SRI_LANKA_TIMEZONE);
    // Asia/Colombo is UTC+5:30 → 19:30
    expect(label).toMatch(/3 Dec 2026/);
    expect(label).toMatch(/19:30/);
  });

  it("derives a display name from the email local part", () => {
    expect(customerDisplayName("ada.lovelace@example.com")).toBe("ada.lovelace");
    expect(customerDisplayName("")).toBe("—");
  });
});
