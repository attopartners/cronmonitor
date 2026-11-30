import { describe, expect, it } from "vitest";
import golden from "../../reporter/test/fixtures/report.golden.json";
import { parseReport } from "../src/api/report";

// The reporter's own test pins its output to this file; the worker must accept it.
describe("contract", () => {
  it("contract: the reporter's golden report parses", () => {
    const r = parseReport(golden);
    expect(r.cronjobs.map((c) => `${c.namespace}/${c.name}`)).toEqual(golden.cronjobs.map((c) => `${c.namespace}/${c.name}`));
    expect(r.jobs).toHaveLength(golden.jobs.length);
    // A suspended CronJob arrives as suspend: true, which syncs as paused.
    expect(r.cronjobs.find((c) => c.name === "paused")?.suspend).toBe(true);
  });
});

import gemWire from "../../gem/spec/fixtures/wire.golden.json";
import { parsePing, parseSync } from "../src/api/validate";

// The gem's wire spec pins its real sync and ping bodies, per Appraisal leg,
// to this file; the worker must accept every one of them.
describe("contract: gem", () => {
  const entries = Object.entries(gemWire as Record<string, unknown>);
  it("contract: the gem's golden file covers every leg", () => {
    const legs = new Set(entries.map(([k]) => k.split("/")[0]));
    expect([...legs].sort()).toEqual(["cron_new", "cron_old", "scheduler_new", "scheduler_old", "sq_new", "sq_old"]);
  });
  it.each(entries)("contract: gem %s parses", (name, body) => {
    if (name.endsWith("_sync")) {
      const p = parseSync(body);
      expect(p.jobs.length).toBeGreaterThan(0);
    } else {
      const e = parsePing(body);
      expect(typeof e.attemptId).toBe("string");
      if (e.jid !== null) expect(typeof e.jid).toBe("string");
    }
  });
});
