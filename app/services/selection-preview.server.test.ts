import { describe, expect, it } from "vitest";
import {
  getSelectionBlockReason,
  isSubscriberSelectable,
} from "./selection-preview.server";
import { MarketingConsentState } from "../lib/prisma.server";

function baseSubscriber(
  overrides: Partial<{
    marketingConsentState: (typeof MarketingConsentState)[keyof typeof MarketingConsentState];
    isSuppressed: boolean;
    eligible: boolean;
    paused: boolean;
    deletedAt: Date | null;
  }> = {},
) {
  return {
    marketingConsentState: MarketingConsentState.SUBSCRIBED,
    isSuppressed: false,
    eligible: true,
    paused: false,
    deletedAt: null,
    ...overrides,
  };
}

describe("selection subscriber gates", () => {
  it("allows subscribed eligible customers", () => {
    expect(isSubscriberSelectable(baseSubscriber())).toBe(true);
    expect(getSelectionBlockReason(baseSubscriber())).toBeNull();
  });

  it("blocks unsubscribed and suppressed customers", () => {
    expect(
      getSelectionBlockReason(
        baseSubscriber({
          marketingConsentState: MarketingConsentState.UNSUBSCRIBED,
        }),
      ),
    ).toBe("marketing_not_subscribed");
    expect(
      getSelectionBlockReason(baseSubscriber({ isSuppressed: true })),
    ).toBe("customer_suppressed");
  });

  it("blocks paused and ineligible customers", () => {
    expect(getSelectionBlockReason(baseSubscriber({ paused: true }))).toBe(
      "customer_paused",
    );
    expect(getSelectionBlockReason(baseSubscriber({ eligible: false }))).toBe(
      "customer_ineligible",
    );
  });
});
