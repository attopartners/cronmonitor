import type { Check } from "./types";

export type ThresholdSource = "override" | "gem" | "source" | "default";

export interface Thresholds {
  /** Seconds after an occurrence before it is late. null for manual kind: never late. */
  graceSeconds: number | null;
  graceFrom: ThresholdSource | null;
  /** Seconds after an occurrence's first start before it is stuck (or unknown_outcome). */
  maxRuntimeSeconds: number;
  maxRuntimeFrom: ThresholdSource;
}

const MIN = 60;
const HOUR = 3600;
/** A cron or interval check that somehow lacks an interval is treated as daily. */
const FALLBACK_INTERVAL = 24 * HOUR;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const positive = (v: number | null | undefined): v is number =>
  typeof v === "number" && Number.isFinite(v) && v > 0;

/**
 * Spec §7.2. Precedence: dashboard override, then the gem's per-job config,
 * then the source's own limit (k8s activeDeadlineSeconds, runtime only), then
 * the default. Every result is finite (codex2#6).
 */
export function thresholds(check: Pick<
  Check,
  | "scheduleKind"
  | "intervalSeconds"
  | "graceOverrideSeconds"
  | "runtimeOverrideSeconds"
  | "gemGraceSeconds"
  | "gemMaxRuntimeSeconds"
  | "sourceMaxRuntimeSeconds"
>): Thresholds {
  const manual = check.scheduleKind === "manual" || check.scheduleKind === null;
  const interval = positive(check.intervalSeconds) ? check.intervalSeconds : FALLBACK_INTERVAL;

  let graceSeconds: number | null = null;
  let graceFrom: ThresholdSource | null = null;
  if (!manual) {
    if (positive(check.graceOverrideSeconds)) [graceSeconds, graceFrom] = [check.graceOverrideSeconds, "override"];
    else if (positive(check.gemGraceSeconds)) [graceSeconds, graceFrom] = [check.gemGraceSeconds, "gem"];
    else [graceSeconds, graceFrom] = [Math.round(clamp(interval * 0.25, 2 * MIN, HOUR)), "default"];
  }

  let maxRuntimeSeconds: number;
  let maxRuntimeFrom: ThresholdSource;
  if (positive(check.runtimeOverrideSeconds)) [maxRuntimeSeconds, maxRuntimeFrom] = [check.runtimeOverrideSeconds, "override"];
  else if (positive(check.gemMaxRuntimeSeconds)) [maxRuntimeSeconds, maxRuntimeFrom] = [check.gemMaxRuntimeSeconds, "gem"];
  else if (positive(check.sourceMaxRuntimeSeconds)) [maxRuntimeSeconds, maxRuntimeFrom] = [check.sourceMaxRuntimeSeconds, "source"];
  else if (manual) [maxRuntimeSeconds, maxRuntimeFrom] = [HOUR, "default"];
  else [maxRuntimeSeconds, maxRuntimeFrom] = [Math.round(clamp(interval, 15 * MIN, 6 * HOUR)), "default"];

  return { graceSeconds, graceFrom, maxRuntimeSeconds, maxRuntimeFrom };
}
