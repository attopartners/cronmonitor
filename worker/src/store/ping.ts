import { type PingEvent, decidePing } from "../domain/ping";
import type { Decision } from "../domain/types";
import { transact } from "./commit";
import { loadCheckSnapshot } from "./load";

/** Apply one ping: read the check, decide, commit; re-read on a lost race (3×, then RaceExhausted). */
export function applyPing(db: D1Database, e: PingEvent, now: () => string): Promise<Decision> {
  return transact(db, async () => {
    const { snap, readSet } = await loadCheckSnapshot(db, e.check, e.attemptId, e.jid);
    const at = now();
    return { readSet, decision: decidePing(snap, e, at), now: at };
  });
}
