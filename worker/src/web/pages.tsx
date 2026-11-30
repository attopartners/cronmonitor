/** @jsxImportSource hono/jsx */
import { raw } from "hono/html";
import type { Child, FC } from "hono/jsx";
import type { Thresholds } from "../domain/thresholds";
import type { Attempt, Check, Incident, Reporter } from "../domain/types";
import { type CheckState, type IdentityWarning, STRIP_RUNS, stateOf } from "./data";

// Dark first; the light palette keeps the same roles. Blue is "fine", orange is
// "look at this": the pair stays apart for colour-blind readers, and every
// state is also spelled out in words.
const CSS = `
:root { color-scheme: dark light;
  --bg:#0f1115; --raised:#161920; --fg:#eceef2; --muted:#959cab; --line:#22262e; --line2:#1a1d23;
  --accent:#6cb8ff; --bad:#ff9f43; --warn:#ffd08a; --ok:#6cb8ff;
  --run-ok:#2f6fae; --run-bad:#ff9f43; --run-live:#8ac6ff; --run-none:#2a2e37; }
@media (prefers-color-scheme: light) { :root {
  --bg:#f7f8fa; --raised:#fff; --fg:#16181d; --muted:#5b6270; --line:#dcdfe5; --line2:#eaecf0;
  --accent:#1f6fc4; --bad:#b35400; --warn:#8a5a00; --ok:#1f6fc4;
  --run-ok:#3d7fc2; --run-bad:#c4620a; --run-live:#b5d9ff; --run-none:#dcdfe5; } }
* { box-sizing: border-box; }
body { font: 14px/1.45 Geist, system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; color: var(--fg); background: var(--bg); }
a { color: var(--fg); text-decoration: none; } a:hover { color: var(--accent); }
code, .mono { font-family: "Geist Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 12px; }
.muted { color: var(--muted); }
header.top { display:flex; flex-wrap:wrap; align-items:center; gap:24px; padding:16px 40px; border-bottom:1px solid var(--line); }
header.top .brand { font-weight:700; font-size:16px; letter-spacing:-.02em; } header.top .brand span { color: var(--accent); }
header.top nav { display:flex; gap:20px; } header.top nav a { color: var(--muted); padding:8px 0 4px; border-bottom:2px solid transparent; }
header.top nav a.on { color: var(--fg); border-bottom-color: var(--accent); }
header.top .clock { margin-left:auto; }
main { max-width: 1360px; margin: 0 auto; padding: 32px 40px 64px; }
h1 { font-size: 1.5rem; letter-spacing:-.02em; font-weight:600; margin: .25rem 0 1rem; }
h2 { font-size: 1.1rem; letter-spacing:-.01em; font-weight:600; margin: 2rem 0 .5rem; }
table { border-collapse: collapse; width: 100%; margin: .5rem 0 1.5rem; }
th, td { text-align: left; padding: .5rem .75rem .5rem 0; border-bottom: 1px solid var(--line2); vertical-align: baseline; }
th { color: var(--muted); font-weight: 500; font-size: 12px; border-bottom-color: var(--line); }
.s-late,.s-stuck,.s-failing,.s-unknown { color: var(--bad); font-weight: 600; }
.s-paused,.s-missing,.s-unregistered,.s-unsupported { color: var(--warn); font-weight: 600; }
.bad { color: var(--bad); }
.s-ok { color: var(--ok); } .s-retired { color: var(--muted); }
form.inline { display: inline; margin-right: .4rem; }
button { font: inherit; font-size: 13px; color: var(--fg); background: var(--raised); border: 1px solid var(--line); border-radius: 6px; padding: .35rem .75rem; cursor: pointer; }
button:hover { border-color: var(--accent); }
a:focus-visible, button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
button { min-height: 36px; }
td { overflow-wrap: anywhere; }
.row .meta { display:flex; flex-wrap:wrap; column-gap:12px; }
input[type=number] { width: 7rem; font: inherit; color: var(--fg); background: var(--raised); border: 1px solid var(--line); border-radius: 6px; padding: .3rem .5rem; }
.err { white-space: pre-wrap; max-width: 40rem; }
.scroll { overflow-x: auto; }
.hero { display:flex; flex-wrap:wrap; gap:32px; align-items:end; margin-bottom: 8px; }
.hero > div:first-child { flex: 1 1 480px; }
.eyebrow { color: var(--bad); letter-spacing: .04em; } .eyebrow.calm { color: var(--accent); }
.hero h1 { font-size: 2.25rem; line-height:1.15; margin: .4rem 0 0; text-wrap: balance; }
.legend { display:flex; flex-wrap:wrap; gap:20px; font-size:12px; color: var(--muted); }
.legend span { display:inline-flex; align-items:center; gap:8px; }
.group { margin-top: 36px; }
.group-head { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 12px; padding-bottom:10px; border-bottom:1px solid var(--line); }
.group-head h2 { margin: 0; } .group-head .mono:last-child { margin-left:auto; }
.row { display:grid; grid-template-columns: minmax(200px,2fr) minmax(240px,3fr) minmax(220px,1fr); gap:24px; align-items:center; padding:12px 0; border-bottom:1px solid var(--line2); }
.row .job { display:flex; flex-direction:column; gap:3px; min-width:0; } .row .job a { font-weight:600; font-size:15px; overflow-wrap:anywhere; }
.row .end { display:flex; flex-direction:column; gap:3px; align-items:flex-end; text-align:right; }
.nowrap { white-space: nowrap; }
@media (max-width: 760px) {
  table.incidents, table.incidents tbody, table.incidents tr, table.incidents td { display: block; }
  table.incidents th { display: none; }
  table.incidents tr { padding: 12px 0; border-bottom: 1px solid var(--line2); }
  table.incidents td { border: 0; padding: 2px 0; }
  table.incidents td[data-label]::before { content: attr(data-label) " "; color: var(--muted); font-family: system-ui, sans-serif; }
  table.incidents td:last-child { padding-top: 8px; }
}
@media (max-width: 760px) { .row { grid-template-columns: 1fr; gap: 8px; } .row .end { align-items:flex-start; text-align:left; } header.top, main { padding-left:16px; padding-right:16px; } }
.strip { display:flex; gap:3px; align-items:center; }
.check-strip { margin: 0 0 20px; max-width: 620px; }
table.facts th { width: 180px; font-size: 13px; border-bottom-color: var(--line2); }
.run { flex:1; max-width:22px; height:24px; border-radius:3px; }
.legend .run { flex:none; width:12px; height:18px; }
.run-success { background: var(--run-ok); } .run-failure { background: var(--run-bad); } .run-running { background: var(--run-live); box-shadow: inset 0 0 0 1.5px var(--run-ok); }
.run-abandoned, .run-unknown { border: 1.5px solid var(--muted); }
.run-missed { border: 1.5px dashed var(--run-bad); } .run-none { border: 1px solid var(--run-none); }
`;

export const Layout: FC<{ title: string; now: string; active?: "overview" | "health"; children?: Child }> = ({ title, now, active, children }) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{title}: cronmonitor</title>
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin="" />
      <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@400;500&display=swap" />
      {/* A constant, and JSX would escape its quotes and ">" into invalid CSS. */}
      <style>{raw(CSS)}</style>
    </head>
    <body>
      <header class="top">
        <span class="brand">cron<span>monitor</span></span>
        <nav>
          <a href="/" class={active === "overview" ? "on" : ""}>Overview</a>
          <a href="/health" class={active === "health" ? "on" : ""}>Health</a>
        </nav>
        <span class="clock mono muted">{t(now)}</span>
      </header>
      <main>{children}</main>
    </body>
  </html>
);

const t = (v: string | null | undefined) => (v ? `${v.slice(0, 16).replace("T", " ")} UTC` : "—");
export const checkHref = (key: string) => `/checks/${encodeURIComponent(key)}`;
const STATE_LABEL: Partial<Record<CheckState, string>> = { unsupported: "unsupported version", ok: "on time" };
const State: FC<{ s: CheckState }> = ({ s }) => <span class={`s-${s}`}>{STATE_LABEL[s] ?? s}</span>;

function incidentLine(i: Incident): string {
  const d = i.detail ?? {};
  if (i.kind === "late" && typeof d.missed === "number" && d.missed > 1) return `late (${d.missed} occurrences missed)`;
  if (i.kind === "failing" && typeof d.error === "string") return `failing: ${d.error.slice(0, 120)}`;
  if (i.kind === "schedule_removed" && Array.isArray(d.jobs)) return `removed: ${(d.jobs as string[]).join(", ")}`;
  return i.kind.replace("_", " ");
}

type Cell = { kind: Attempt["outcome"] | "missed" | "none"; label: string };

/**
 * The run strip: the last `size` attempts, oldest on the left. An open late
 * incident adds its outstanding missed occurrences at the right, since a run
 * that never happened has no attempt row. A late run that has since served one
 * of them (the incident stays open until the last is served) is not counted twice.
 */
export function stripCells(attempts: Attempt[], open: Incident[], size = STRIP_RUNS): Cell[] {
  const late = open.find((i) => i.kind === "late");
  let missed = 0;
  if (late) {
    const d = late.detail ?? {};
    const total = Math.max(1, typeof d.missed === "number" ? d.missed : 1);
    const last = typeof d.lastMissed === "string" ? d.lastMissed : late.subject;
    const served = new Set(attempts.map((a) => a.occurrence).filter((o): o is string => o !== null && o >= late.subject && o <= last));
    // Still open, so at least the latest missed occurrence is outstanding.
    missed = Math.min(size, Math.max(1, total - served.size));
  }
  const ran: Cell[] = attempts.map((a) => ({
    kind: a.outcome,
    label: `${a.outcome === "failure" && a.final === false ? "failure (will retry)" : a.outcome}, ${t(a.occurrence ?? a.startedAt)}`,
  }));
  const cells = [...ran, ...Array.from({ length: missed }, (): Cell => ({ kind: "missed", label: "missed" }))].slice(-size);
  return [...Array.from({ length: size - cells.length }, (): Cell => ({ kind: "none", label: "no run recorded" })), ...cells];
}

const Strip: FC<{ cells: Cell[] }> = ({ cells }) => {
  const counts = new Map<string, number>();
  for (const c of cells) if (c.kind !== "none") counts.set(c.kind, (counts.get(c.kind) ?? 0) + 1);
  const summary = counts.size ? [...counts].map(([k, n]) => `${n} ${k}`).join(", ") : "no runs recorded";
  return (
    <div class="strip" role="img" aria-label={`Last ${cells.length} runs: ${summary}`}>
      {cells.map((c) => <span class={`run run-${c.kind}`} title={c.label} aria-hidden="true"></span>)}
    </div>
  );
};

const Legend: FC = () => (
  <div class="legend" aria-hidden="true">
    {(["success", "failure", "missed", "running"] as const).map((k) => <span><span class={`run run-${k}`}></span>{k}</span>)}
  </div>
);

const nextLine = (c: Check, s: CheckState): string => {
  if (s === "missing") return `gone since ${t(c.missingSince)}`;
  if (s === "unregistered") return "pings with no schedule";
  if (s === "unsupported") return "runs not reported";
  if (c.scheduleKind === "interval") return `every ${c.intervalSeconds ?? "?"} s`;
  return c.nextDueAt ? `next ${t(c.nextDueAt)}` : "—";
};

const LOOK_AT: CheckState[] = ["missing", "unregistered", "unsupported"];

function headline(open: Incident[], states: CheckState[]): { eyebrow: string; title: string } {
  if (open.length === 0) {
    const w = states.filter((s) => LOOK_AT.includes(s)).length;
    if (w) return { eyebrow: "NOTHING OPEN", title: `${w} ${w === 1 ? "check needs" : "checks need"} a look.` };
    return { eyebrow: "NOTHING OPEN", title: `All ${states.length} checks are quiet.` };
  }
  const n = open.length;
  return { eyebrow: `${n} OPEN`, title: `${n} ${n === 1 ? "incident needs" : "incidents need"} a look.` };
}

export const Overview: FC<{ checks: Check[]; open: Incident[]; runs: Record<string, Attempt[]>; now: string; ns: string | null }> = ({
  checks,
  open,
  runs,
  now,
  ns,
}) => {
  // ?ns= is a cluster or a cluster/namespace; a cluster-level incident shows under any of its namespaces.
  const inScope = (cluster: string, namespace: string | null) =>
    !ns || ns === cluster || ns === `${cluster}/${namespace}` || (namespace === null && ns.startsWith(`${cluster}/`));
  open = open.filter((i) => inScope(i.cluster, i.namespace));
  const byKey = new Map<string, Incident[]>();
  for (const i of open) if (i.checkKey) byKey.set(i.checkKey, [...(byKey.get(i.checkKey) ?? []), i]);
  const groups = new Map<string, Check[]>();
  for (const c of checks) {
    if (!inScope(c.cluster, c.namespace)) continue;
    const g = `${c.cluster}/${c.namespace}`;
    groups.set(g, [...(groups.get(g) ?? []), c]);
  }
  const sourceLevel = open.filter((i) => i.checkKey === null);
  const stateFor = (c: Check) => stateOf(c, byKey.get(c.key) ?? [], now);
  const h = headline(open, [...groups.values()].flat().map(stateFor));
  return (
    <Layout title="Overview" now={now} active="overview">
      <section class="hero">
        <div>
          <span class={`eyebrow mono${open.length ? "" : " calm"}`}>{h.eyebrow}</span>
          <h1>{h.title}</h1>
        </div>
        <Legend />
      </section>
      {open.length ? (
        <div class="scroll">
          <table class="incidents">
            <tr><th>Where</th><th>What</th><th>Since</th><th>Alert sent</th><th></th></tr>
            {[...sourceLevel, ...open.filter((i) => i.checkKey !== null)].map((i) => (
              <tr>
                <td>{i.checkKey ? <a href={checkHref(i.checkKey)}>{i.checkKey}</a> : i.scope}</td>
                <td class="bad">{incidentLine(i)}{i.detail?.grouped ? <span class="muted"> (grouped)</span> : null}</td>
                <td class="mono nowrap" data-label="Since">{t(i.openedAt)}</td>
                <td class="mono nowrap" data-label="Alert sent">{t(i.alertSentAt)}</td>
                <td>
                  <form class="inline" method="post" action={`/incidents/${encodeURIComponent(i.id)}/dismiss`}>
                    <button aria-label={`Dismiss ${incidentLine(i)} on ${i.checkKey ?? i.scope}`}>Dismiss</button>
                  </form>
                </td>
              </tr>
            ))}
          </table>
        </div>
      ) : null}
      {[...groups].map(([g, cs]) => {
        const [cluster, namespace] = g.split("/");
        const counts = new Map<CheckState, number>();
        for (const c of cs) counts.set(stateFor(c), (counts.get(stateFor(c)) ?? 0) + 1);
        return (
          <section class="group">
            <div class="group-head">
              <h2>{namespace}</h2>
              <span class="mono muted">{cluster}</span>
              <span class="muted">{[...counts].map(([s, n]) => `${n} ${STATE_LABEL[s] ?? s}`).join(", ")}</span>
              <span class="mono muted">last {STRIP_RUNS} runs →</span>
            </div>
            {cs.map((c) => {
              const mine = byKey.get(c.key) ?? [];
              const s = stateFor(c);
              return (
                <div class="row">
                  <div class="job">
                    <a href={checkHref(c.key)}>{c.jobKey}</a>
                    <span class="meta mono muted"><span>{c.source}</span><span>{c.scheduleLabel ?? c.schedule ?? "no schedule synced"}</span></span>
                  </div>
                  <Strip cells={stripCells(runs[c.key] ?? [], mine)} />
                  <div class="end">
                    <State s={s} />
                    <span class="mono muted nowrap">{nextLine(c, s)}</span>
                    <span class="mono muted nowrap">last ok {t(c.lastSuccessAt)}</span>
                  </div>
                </div>
              );
            })}
          </section>
        );
      })}
      {groups.size === 0 ? <p class="muted">No checks yet.</p> : null}
    </Layout>
  );
};

export const CheckPage: FC<{ check: Check; thresholds: Thresholds; attempts: Attempt[]; runs: Attempt[]; incidents: Incident[]; now: string }> = ({
  check: c,
  thresholds: th,
  attempts,
  runs,
  incidents,
  now,
}) => {
  const open = incidents.filter((i) => i.closedAt === null);
  const base = checkHref(c.key);
  const warnings = [
    ...(c.sourceInfo?.warnings ?? []),
    ...(c.scheduleKind === null ? ["No sync received: pings arrive for this job, but no scheduler has declared it."] : []),
    ...(c.missingSince ? [`Missing from the schedule since ${t(c.missingSince)}.`] : []),
    ...(c.sourceInfo?.unsupported
      ? [`Unsupported version: ${c.sourceInfo.unsupported} is outside the gem's tested range, so its runs aren't reported. Only the schedule is.`]
      : []),
  ];
  return (
    <Layout title={c.jobKey} now={now} active="overview">
      <h1>
        {c.jobKey} <State s={stateOf(c, open, now)} />
      </h1>
      <p class="muted">{c.key}</p>
      <div class="check-strip"><Strip cells={stripCells(runs, open)} /></div>
      {warnings.length ? <ul>{warnings.map((w) => <li class="s-paused">{w}</li>)}</ul> : null}
      <table class="facts">
        <tr><th>Schedule</th><td><code>{c.scheduleLabel ?? c.schedule ?? "—"}</code> ({c.scheduleKind ?? "unregistered"}, {c.timeZone})</td></tr>
        <tr><th>Class</th><td>{c.jobClass ?? "—"}</td></tr>
        <tr><th>Next due</th><td>{t(c.nextDueAt)} <span class="muted">source says {t(c.sourceNextDueAt)}</span></td></tr>
        <tr><th>Last start / success</th><td>{t(c.lastStartAt)} / {t(c.lastSuccessAt)}</td></tr>
        <tr><th>Late after</th><td>{th.graceSeconds === null ? "never (manual)" : `${th.graceSeconds} s`} <span class="muted">{th.graceFrom}</span></td></tr>
        <tr><th>Stuck after</th><td>{th.maxRuntimeSeconds} s <span class="muted">{th.maxRuntimeFrom}</span></td></tr>
        <tr><th>Paused</th><td>{c.sourcePaused ? "by the scheduler" : c.pausedUntil === "forever" ? "until resumed" : c.pausedUntil && c.pausedUntil > now ? `until ${t(c.pausedUntil)}` : "no"}</td></tr>
        <tr><th>Last synced</th><td>{t(c.lastSyncedAt)} {c.lastBootSyncAt ? <span class="muted">boot {t(c.lastBootSyncAt)}</span> : null}</td></tr>
        {c.sourceInfo?.lastSuccessfulTime ? <tr><th>k8s lastSuccessfulTime</th><td>{t(c.sourceInfo.lastSuccessfulTime)} <span class="muted">(shown only; not used for alerts)</span></td></tr> : null}
      </table>

      <h2>Actions</h2>
      <p>
        {[["1 h", "3600"], ["24 h", "86400"], ["until resumed", ""]].map(([label, secs]) => (
          <form class="inline" method="post" action={`${base}/pause`}>
            <input type="hidden" name="seconds" value={secs} />
            <button>Pause {label}</button>
          </form>
        ))}
        <form class="inline" method="post" action={`${base}/resume`}><button>Resume</button></form>
        <form class="inline" method="post" action={`${base}/retire`}><button>Retire</button></form>
      </p>
      <form method="post" action={`${base}/overrides`}>
        <label for="grace">Override late after</label> <input id="grace" type="number" min="1" name="grace" value={c.graceOverrideSeconds ?? ""} /> s,{" "}
        <label for="runtime">stuck after</label> <input id="runtime" type="number" min="1" name="runtime" value={c.runtimeOverrideSeconds ?? ""} /> s{" "}
        <button>Save</button> <span class="muted">(leave empty to clear)</span>
      </form>

      <h2>Incidents</h2>
      <table>
        <tr><th>Kind</th><th>Occurrence</th><th>Opened</th><th>Closed</th><th></th></tr>
        {incidents.map((i) => (
          <tr>
            <td>{incidentLine(i)}</td>
            <td>{i.subject ? t(i.subject) : "—"}</td>
            <td>{t(i.openedAt)}</td>
            <td>{i.closedAt ? `${t(i.closedAt)} (${i.closeReason})` : "open"}</td>
            <td>
              {i.closedAt === null ? (
                <form class="inline" method="post" action={`/incidents/${encodeURIComponent(i.id)}/dismiss`}><button aria-label={`Dismiss ${incidentLine(i)} on ${i.checkKey ?? i.scope}`}>Dismiss</button></form>
              ) : null}
            </td>
          </tr>
        ))}
      </table>

      <h2>Last {attempts.length} attempts</h2>
      <table>
        <tr><th>Occurrence</th><th>Started</th><th>Duration</th><th>Outcome</th><th>Error</th></tr>
        {attempts.map((a) => (
          <tr>
            <td>{t(a.occurrence)}</td>
            <td>{t(a.startedAt)}</td>
            <td>{a.startedAt && a.finishedAt ? `${Math.round((Date.parse(a.finishedAt) - Date.parse(a.startedAt)) / 1000)} s` : a.outcome === "running" ? "running" : "—"}</td>
            <td>{a.outcome}{a.outcome === "failure" ? (a.final ? " (final)" : " (will retry)") : ""}</td>
            <td class="err">{a.error ?? ""}</td>
          </tr>
        ))}
      </table>
    </Layout>
  );
};

export const HealthPage: FC<{
  now: string;
  lastTickAt: string | null;
  watchdog: { at: string; status: string } | null;
  reporters: Reporter[];
  dead: { id: string; kind: string; scope: string; incident_kind: string; dead_at: string; last_error: string | null }[];
  identity: IdentityWarning[];
  historyWarnings: { key: string; warnings: string[] }[];
  flash: string | null;
}> = (h) => (
  <Layout title="Health" now={h.now} active="health">
    <h1>Health</h1>
    {h.flash ? <p><b>{h.flash}</b></p> : null}
    <table class="facts">
      <tr><th>Last tick</th><td>{t(h.lastTickAt)}</td></tr>
      <tr><th>Watchdog</th><td>{h.watchdog ? `${h.watchdog.status} at ${t(h.watchdog.at)}` : "never pinged (WATCHDOG_URL unset?)"}</td></tr>
    </table>
    <form method="post" action="/slack-test"><button>Send a Slack test message</button></form>

    <h2>Reporters</h2>
    <table>
      <tr><th>Cluster</th><th>Last report</th><th>State</th><th>Last counts</th></tr>
      {h.reporters.map((r) => (
        <tr>
          <td>{r.cluster}</td>
          <td>{t(r.lastReportAt)}</td>
          <td>{r.staleSince ? <span class="s-late">stale since {t(r.staleSince)}</span> : <span class="s-ok">ok</span>}</td>
          <td>{r.lastCounts ? Object.entries(r.lastCounts).map(([k, v]) => `${v} ${k}`).join(", ") : "—"}</td>
        </tr>
      ))}
    </table>
    {h.reporters.some((r) => r.lastSkipped?.length) ? (
      <>
        <h2>Skipped Jobs</h2>
        <p class="muted">Jobs the latest report carried that failed validation. They are left out; the rest of the report applied.</p>
        <table>
          <tr><th>Cluster</th><th>Job</th><th>Problem</th></tr>
          {h.reporters.flatMap((r) =>
            (r.lastSkipped ?? []).map((s) => (
              <tr>
                <td>{r.cluster}</td>
                <td class="s-paused">{s.namespace ?? "?"}/{s.name ?? "?"}</td>
                <td><code>{s.path}</code>: {s.error}</td>
              </tr>
            )),
          )}
        </table>
      </>
    ) : null}

    <h2>Identity cross-check</h2>
    {h.identity.length === 0 ? (
      <p class="muted">No (cluster, namespace, source) synced from more than one Deployment in the last hour.</p>
    ) : (
      <table>
        <tr><th>Source</th><th>Deployments syncing it in the last hour</th></tr>
        {h.identity.map((w) => <tr><td class="s-late">{w.scope}</td><td>{w.prefixes.join(", ")}</td></tr>)}
      </table>
    )}

    <h2>History-limit and schedule warnings</h2>
    {h.historyWarnings.length === 0 ? <p class="muted">None.</p> : (
      <table>{h.historyWarnings.map((w) => <tr><td><a href={checkHref(w.key)}>{w.key}</a></td><td>{w.warnings.join("; ")}</td></tr>)}</table>
    )}

    <h2>Dead alerts</h2>
    {h.dead.length === 0 ? <p class="muted">None.</p> : (
      <table>
        <tr><th>Gave up</th><th>Alert</th><th>Where</th><th>Last error</th></tr>
        {h.dead.map((d) => <tr><td>{t(d.dead_at)}</td><td>{d.kind} ({d.incident_kind})</td><td>{d.scope}</td><td class="err">{d.last_error ?? ""}</td></tr>)}
      </table>
    )}
  </Layout>
);
