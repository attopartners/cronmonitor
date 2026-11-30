// Source-level sync (plan 1.9). A sync is a transition of the whole source:
// its readSet is the source row, every check of the source at its read
// version, and every new job key read as absent. A ping or tick that commits
// on any of those checks between the sync's read and its commit makes the
// sync's fence fail, and it recomputes from the new state, in either order.
// Every membership write is in that one batch.
import { type SyncPayload, decideRetire, decideSync } from "../domain/sync";
import type { Decision, Source } from "../domain/types";
import { transact } from "./commit";
import { loadSourceSnapshot } from "./load";

export function applySync(db: D1Database, p: SyncPayload, now: () => string): Promise<Decision> {
  return transact(db, async () => {
    const { snap, readSet } = await loadSourceSnapshot(db, p.cluster, p.namespace, p.source, p.jobs.map((j) => j.key));
    const at = now();
    return { readSet, decision: decideSync(snap, p, at), now: at };
  });
}

/** Tick-side: retire checks missing for 7 days. One attempt; the next tick retries a lost race. */
export function applyRetire(db: D1Database, cluster: string, namespace: string, source: Source, now: string): Promise<Decision> {
  return transact(
    db,
    async () => {
      const { snap, readSet } = await loadSourceSnapshot(db, cluster, namespace, source, []);
      return { readSet, decision: decideRetire(snap, now), now };
    },
    1,
  );
}
