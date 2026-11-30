import { describe, expect, it } from "vitest";
import { thresholds } from "../src/domain/thresholds";

const base = {
  scheduleKind: "cron" as const,
  intervalSeconds: 86400,
  graceOverrideSeconds: null,
  runtimeOverrideSeconds: null,
  gemGraceSeconds: null,
  gemMaxRuntimeSeconds: null,
  sourceMaxRuntimeSeconds: null,
};

describe("thresholds", () => {
  it.each([
    ["every-5-min", { intervalSeconds: 300 }, 120, "default", 900, "default"],
    ["nightly", { intervalSeconds: 86400 }, 3600, "default", 21600, "default"],
    ["hourly", { intervalSeconds: 3600 }, 900, "default", 3600, "default"],
    ["interval kind (every 30m)", { scheduleKind: "interval" as const, intervalSeconds: 1800 }, 450, "default", 1800, "default"],
    ["manual", { scheduleKind: "manual" as const, intervalSeconds: null }, null, null, 3600, "default"],
    ["manual with activeDeadlineSeconds", { scheduleKind: "manual" as const, intervalSeconds: null, sourceMaxRuntimeSeconds: 7200 }, null, null, 7200, "source"],
    ["source limit", { sourceMaxRuntimeSeconds: 600 }, 3600, "default", 600, "source"],
    ["gem beats source", { sourceMaxRuntimeSeconds: 600, gemMaxRuntimeSeconds: 1200, gemGraceSeconds: 300 }, 300, "gem", 1200, "gem"],
    ["override beats gem", { gemMaxRuntimeSeconds: 1200, gemGraceSeconds: 300, runtimeOverrideSeconds: 60, graceOverrideSeconds: 30 }, 30, "override", 60, "override"],
  ])("%s", (_name, patch, grace, graceFrom, runtime, runtimeFrom) => {
    const t = thresholds({ ...base, ...patch });
    expect([t.graceSeconds, t.graceFrom, t.maxRuntimeSeconds, t.maxRuntimeFrom]).toEqual([grace, graceFrom, runtime, runtimeFrom]);
  });

  it("codex2#6: thresholds always finite, even with missing or junk inputs", () => {
    for (const intervalSeconds of [null, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const scheduleKind of ["cron", "interval", "manual", null] as const) {
        const t = thresholds({ ...base, scheduleKind, intervalSeconds, gemGraceSeconds: Number.NaN, runtimeOverrideSeconds: -1 });
        expect(Number.isFinite(t.maxRuntimeSeconds)).toBe(true);
        expect(t.maxRuntimeSeconds).toBeGreaterThan(0);
        if (t.graceSeconds !== null) expect(Number.isFinite(t.graceSeconds)).toBe(true);
      }
    }
  });
});
