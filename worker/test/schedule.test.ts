import { describe, expect, it } from "vitest";
import { classify, intervalSeconds, isValidCron, nextOccurrence, previousOccurrence } from "../src/domain/schedule";

describe("schedule", () => {
  it("schedule: 0 5 31 2 * is manual", () => {
    expect(classify("0 5 31 2 *", "UTC", "2026-12-01T00:00:00.000Z")).toBe("manual");
    expect(nextOccurrence("0 5 31 2 *", "UTC", "2026-12-01T00:00:00.000Z")).toBeNull();
    expect(classify("0 3 * * *", "UTC", "2026-12-01T00:00:00.000Z")).toBe("cron");
  });

  it("schedule: a leap-day-only job more than 366 days out is manual", () => {
    expect(classify("0 0 29 2 *", "UTC", "2026-12-01T00:00:00.000Z")).toBe("manual");
    expect(classify("0 0 29 2 *", "UTC", "2027-12-01T00:00:00.000Z")).toBe("cron");
  });

  it("schedule: DST in Europe/London", () => {
    // 07:00 London is 07:00Z in winter and 06:00Z in summer.
    expect(nextOccurrence("0 7 * * *", "Europe/London", "2027-03-27T12:00:00.000Z")).toBe("2027-03-28T06:00:00.000Z");
    expect(nextOccurrence("0 7 * * *", "Europe/London", "2027-10-30T12:00:00.000Z")).toBe("2027-10-31T07:00:00.000Z");
    expect(previousOccurrence("0 7 * * *", "Europe/London", "2027-03-29T06:30:00.000Z")).toBe("2027-03-29T06:00:00.000Z");
  });

  it("schedule: tz-less = UTC", () => {
    expect(nextOccurrence("0 7 * * *", null, "2027-06-01T00:00:00.000Z")).toBe("2027-06-01T07:00:00.000Z");
    expect(nextOccurrence("0 7 * * *", "", "2027-06-01T00:00:00.000Z")).toBe("2027-06-01T07:00:00.000Z");
  });

  it("schedule: next is strictly after, previous is at or before", () => {
    const t = "2026-12-01T07:00:00.000Z";
    expect(nextOccurrence("0 7 * * *", "UTC", t)).toBe("2026-12-02T07:00:00.000Z");
    expect(previousOccurrence("0 7 * * *", "UTC", t)).toBe(t);
    expect(previousOccurrence("0 7 * * *", "UTC", "2026-12-01T06:59:59.000Z")).toBe("2026-11-30T07:00:00.000Z");
  });

  it("schedule: interval is the smallest gap among the next five", () => {
    expect(intervalSeconds("*/5 * * * *", "UTC", "2026-12-01T00:00:00.000Z")).toBe(300);
    // Weekdays at 07:00 from a Monday: gaps are one day.
    expect(intervalSeconds("0 7 * * 1-5", "UTC", "2026-11-30T08:00:00.000Z")).toBe(86400);
    expect(intervalSeconds("0 5 31 2 *", "UTC", "2026-12-01T00:00:00.000Z")).toBeNull();
  });

  it("schedule: day-of-month and day-of-week are ORed, as in k8s", () => {
    expect(nextOccurrence("0 9 1 * 1", "UTC", "2026-12-01T10:00:00.000Z")).toBe("2026-12-07T09:00:00.000Z");
  });

  it("schedule: invalid expressions are detected", () => {
    expect(isValidCron("not a cron")).toBe(false);
    expect(isValidCron("0 7 * * *", "Not/AZone")).toBe(false);
    expect(isValidCron("@daily")).toBe(true);
  });
});
