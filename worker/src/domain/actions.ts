// Dashboard actions on one check (spec §12). Each is a transition like any
// other: computed from a snapshot and committed through the fence.
import type { CheckSnapshot } from "./ping";
import { Transition, rebase } from "./rules";
import { type Iso, addSeconds } from "./time";
import { type Decision, emptyDecision } from "./types";

export type CheckAction =
  | { action: "pause"; seconds: number | null } // null: until resumed
  | { action: "resume" }
  | { action: "overrides"; graceSeconds: number | null; runtimeSeconds: number | null }
  | { action: "dismiss"; incidentId: string }
  | { action: "retire" };

export function decideCheckAction(snap: CheckSnapshot, a: CheckAction, now: Iso): Decision {
  if (snap.check === null) return emptyDecision();
  const t = new Transition(snap.check, snap.open, now);
  switch (a.action) {
    case "pause":
      t.check = { ...t.check, pausedUntil: a.seconds === null ? "forever" : addSeconds(now, a.seconds) };
      break;
    case "resume":
      // Re-evaluates from now: nothing stale (spec §7.4).
      t.check = rebase({ ...t.check, pausedUntil: null }, now);
      break;
    case "overrides":
      t.check = { ...t.check, graceOverrideSeconds: a.graceSeconds, runtimeOverrideSeconds: a.runtimeSeconds };
      break;
    case "dismiss":
      t.close((i) => i.id === a.incidentId, "dismissed");
      break;
    case "retire":
      t.check = { ...t.check, retiredAt: now };
      t.close(() => true, "retired");
      break;
  }
  return t.finish();
}
