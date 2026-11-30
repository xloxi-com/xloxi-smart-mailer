import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SCHEDULE_WEEKDAYS_UTC } from "../services/consent.server";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

function cloudflareCronExpressions(): string[] {
  const raw = readFileSync(join(root, "wrangler.jsonc"), "utf8");
  const match = raw.match(/"crons"\s*:\s*\[([^\]]*)\]/);
  if (!match) throw new Error("wrangler.jsonc triggers.crons missing");
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

describe("Cloudflare cron vs JS Monday/Thursday", () => {
  it("uses named Monday and Thursday at 14:00 UTC", () => {
    expect(cloudflareCronExpressions()).toEqual(["0 14 * * MON,THU"]);
  });

  it("keeps JS weekdays as Monday=1 and Thursday=4", () => {
    // 2026-11-29 Sunday, 2026-11-30 Monday, 2026-12-03 Thursday, 2026-12-02 Wednesday
    expect(new Date("2026-11-29T14:00:00.000Z").getUTCDay()).toBe(0);
    expect(new Date("2026-11-30T14:00:00.000Z").getUTCDay()).toBe(1);
    expect(new Date("2026-12-03T14:00:00.000Z").getUTCDay()).toBe(4);
    expect(new Date("2026-12-02T14:00:00.000Z").getUTCDay()).toBe(3);
    expect(SCHEDULE_WEEKDAYS_UTC).toEqual([1, 4]);
    expect(
      (SCHEDULE_WEEKDAYS_UTC as readonly number[]).includes(
        new Date("2026-11-30T14:00:00.000Z").getUTCDay(),
      ),
    ).toBe(true);
    expect(
      (SCHEDULE_WEEKDAYS_UTC as readonly number[]).includes(
        new Date("2026-11-29T14:00:00.000Z").getUTCDay(),
      ),
    ).toBe(false);
    expect(
      (SCHEDULE_WEEKDAYS_UTC as readonly number[]).includes(
        new Date("2026-12-02T14:00:00.000Z").getUTCDay(),
      ),
    ).toBe(false);
  });
});
