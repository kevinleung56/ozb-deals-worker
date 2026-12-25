import { describe, expect, it } from "vitest";
import { isQuietTime, localParts } from "../src/schedule";

describe("localParts", () => {
  it("converts UTC instants to Sydney local time including daylight saving", () => {
    const summer = localParts(Date.UTC(2026, 11, 25, 15, 0, 0) / 1000, "Australia/Sydney");
    expect(summer).toMatchObject({
      year: 2026,
      month: 12,
      day: 26,
      hour: 2,
      weekday: 6,
      dateKey: "2026-12-26",
    });
    const winter = localParts(Date.UTC(2026, 5, 15, 15, 0, 0) / 1000, "Australia/Sydney");
    expect(winter).toMatchObject({
      year: 2026,
      month: 6,
      day: 16,
      hour: 1,
      weekday: 2,
      dateKey: "2026-06-16",
    });
  });
});

describe("isQuietTime", () => {
  it("handles overnight quiet-hour windows in the configured timezone", () => {
    const quietInstant = Date.UTC(2026, 11, 25, 15, 0, 0) / 1000; // 02:00 AEDT
    const endBoundary = Date.UTC(2026, 11, 25, 20, 0, 0) / 1000; // 07:00 AEDT
    const daytime = Date.UTC(2026, 11, 25, 22, 0, 0) / 1000; // 09:00 AEDT
    expect(isQuietTime(quietInstant, "Australia/Sydney", 23, 7)).toBe(true);
    expect(isQuietTime(endBoundary, "Australia/Sydney", 23, 7)).toBe(false);
    expect(isQuietTime(daytime, "Australia/Sydney", 23, 7)).toBe(false);
  });

  it("supports same-day windows and disabling", () => {
    const instant = Date.UTC(2026, 11, 25, 2, 0, 0) / 1000; // 13:00 AEDT
    expect(isQuietTime(instant, "Australia/Sydney", 13, 15)).toBe(true);
    expect(isQuietTime(instant, "Australia/Sydney", 14, 16)).toBe(false);
    expect(isQuietTime(instant, "Australia/Sydney", 23, 23)).toBe(false);
    expect(isQuietTime(instant, "Australia/Sydney", null, 7)).toBe(false);
  });
});
