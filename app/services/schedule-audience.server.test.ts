import { describe, expect, it } from "vitest";
import {
  campaignSlotEndExclusive,
  campaignSlotStartUtc,
  dueDeadlineUtc,
  isDueForCampaignSlot,
} from "./consent.server";

describe("Mon/Thu campaign due window", () => {
  const thu = new Date("2026-12-03T14:00:00.000Z");

  it("uses Thursday 14:00 as the Dec 3 campaign slot start", () => {
    expect(campaignSlotStartUtc(thu)?.toISOString()).toBe(
      "2026-12-03T14:00:00.000Z",
    );
    expect(campaignSlotEndExclusive(thu).toISOString()).toBe(
      "2026-12-07T14:00:00.000Z",
    );
  });

  it("treats same-day stagger as due for the campaign", () => {
    expect(isDueForCampaignSlot(null, thu)).toBe(true);
    expect(
      isDueForCampaignSlot(new Date("2026-12-03T14:00:00.000Z"), thu),
    ).toBe(true);
    expect(
      isDueForCampaignSlot(new Date("2026-12-03T14:39:00.000Z"), thu),
    ).toBe(true);
  });

  it("excludes the following Monday slot from Thursday's campaign", () => {
    expect(
      isDueForCampaignSlot(new Date("2026-12-07T14:00:00.000Z"), thu),
    ).toBe(false);
  });

  it("expands Mon/Thu scheduler deadline to the next campaign", () => {
    expect(dueDeadlineUtc(thu).toISOString()).toBe("2026-12-07T14:00:00.000Z");
    expect(
      dueDeadlineUtc(new Date("2026-12-02T12:00:00.000Z")).toISOString(),
    ).toBe("2026-12-02T12:00:00.000Z");
  });
});
