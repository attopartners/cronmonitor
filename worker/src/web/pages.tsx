/** @jsxImportSource hono/jsx */
import type { Child, FC } from "hono/jsx";
import type { Thresholds } from "../domain/thresholds";
import type { Attempt, Check, Incident, Reporter } from "../domain/types";
import { type CheckState, type IdentityWarning, stateOf } from "./data";

const CSS = `
:root { color-scheme: light dark; --fg:#1d1d1f; --muted:#6e6e73; --line:#d2d2d7; --bad:#c62828; --warn:#b26a00; --ok:#2e7d32; --bg:#fff; }
@media (prefers-color-scheme: dark) { :root { --fg:#f5f5f7; --muted:#a1a1a6; --line:#3a3a3c; --bad:#ff6b6b; --warn:#ffb74d; --ok:#81c784; --bg:#1c1c1e; } }
body { font: 14px/1.45 system-ui, sans-serif; margin: 0; color: var(--fg); background: var(--bg); }
header { display:flex; gap:1.5rem; align-items:baseline; padding: .75rem 1.5rem; border-bottom: 1px solid var(--line); }
header b { font-size: 1rem; } header a { color: var(--muted); text-decoration: none; }
main { padding: 1rem 1.5rem 3rem; max-width: 1200px; }
table { border-collapse: collapse; width: 100%; margin: .5rem 0 1.5rem; }
th, td { text-align: left; padding: .3rem .6rem .3rem 0; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 500; }
h1 { font-size: 1.25rem; margin: .5rem 0 1rem; } h2 { font-size: 1rem; margin: 1.5rem 0 .25rem; }
.muted { color: var(--muted); } code { font-size: 12px; }
.s-late,.s-stuck,.s-failing,.s-unknown { color: var(--bad); font-weight: 600; }
.s-paused,.s-missing,.s-unregistered,.s-unsupported { color: var(--warn); } .s-ok { color: var(--ok); }
form.inline { display: inline; margin-right: .4rem; }
button { font: inherit; padding: .15rem .6rem; }
input[type=number] { width: 7rem; }
.err { white-space: pre-wrap; max-width: 40rem; }
`;

export const Layout: FC<{ title: string; children?: Child }> = ({ title, children }) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{title} · cronmonitor</title>
      <style>{CSS}</style>
    </head>
    <body>
      <header>
        <b>cronmonitor</b>
        <a href="/">Overview</a>
        <a href="/health">Health</a>
      </header>
      <main>{children}</main>
    </body>
  </html>
);

const t = (v: string | null | undefined) => (v ? `${v.slice(0, 16).replace("T", " ")} UTC` : "—");
export const checkHref = (key: string) => `/checks/${encodeURIComponent(key)}`;
const STATE_LABEL: Partial<Record<CheckState, string>> = { unsupported: "unsupported version" };
const State: FC<{ s: CheckState }> = ({ s }) => <span class={`s-${s}`}>{STATE_LABEL[s] ?? s}</span>;

function incidentLine(i: Incident): string {
  const d = i.detail ?? {};
  if (i.kind === "late" && typeof d.missed === "number" && d.missed > 1) return `late (${d.missed} occurrences missed)`;
  if (i.kind === "failing" && typeof d.error === "string") return `failing: ${d.error.slice(0, 120)}`;
  if (i.kind === "schedule_removed" && Array.isArray(d.jobs)) return `removed: ${(d.jobs as string[]).join(", ")}`;
  return i.kind.replace("_", " ");
}

export const Overview: FC<{ checks: Check[]; open: Incident[]; now: string; ns: string | null }> = ({ checks, open, now, ns }) => {
  const byKey = new Map<string, Incident[]>();
  for (const i of open) if (i.checkKey) byKey.set(i.checkKey, [...(byKey.get(i.checkKey) ?? []), i]);
  const groups = new Map<string, Check[]>();
  for (const c of checks) {
    const g = `${c.cluster}/${c.namespace}`;
    if (ns && g !== ns && c.cluster !== ns) continue;
    groups.set(g, [...(groups.get(g) ?? []), c]);
  }
  const sourceLevel = open.filter((i) => i.checkKey === null);
  return (
    <Layout title="Overview">
      <h1>Open incidents ({open.length})</h1>
      {open.length === 0 ? (
        <p class="muted">Nothing open.</p>
      ) : (
        <table>
          <tr><th>Where</th><th>What</th><th>Since</th><th>Alert sent</th><th></th></tr>
          {[...sourceLevel, ...open.filter((i) => i.checkKey !== null)].map((i) => (
            <tr>
              <td>{i.checkKey ? <a href={checkHref(i.checkKey)}>{i.checkKey}</a> : i.scope}</td>
              <td>{incidentLine(i)}{i.detail?.grouped ? <span class="muted"> (grouped)</span> : null}</td>
              <td>{t(i.openedAt)}</td>
              <td>{t(i.alertSentAt)}</td>
              <td>
                <form class="inline" method="post" action={`/incidents/${encodeURIComponent(i.id)}/dismiss`}>
                  <button>Dismiss</button>
                </form>
              </td>
            </tr>
          ))}
        </table>
      )}
      <h1>Checks</h1>
      {[...groups].map(([g, cs]) => {
        const counts = new Map<CheckState, number>();
        for (const c of cs) {
          const s = stateOf(c, byKey.get(c.key) ?? [], now);
          counts.set(s, (counts.get(s) ?? 0) + 1);
        }
        return (
          <>
            <h2>
              {g} <span class="muted">{[...counts].map(([s, n]) => `${n} ${s}`).join(" · ")}</span>
            </h2>
            <table>
              <tr><th>Job</th><th>Source</th><th>State</th><th>Schedule</th><th>Next due</th><th>Last success</th></tr>
              {cs.map((c) => (
                <tr>
                  <td><a href={checkHref(c.key)}>{c.jobKey}</a></td>
                  <td>{c.source}</td>
                  <td><State s={stateOf(c, byKey.get(c.key) ?? [], now)} /></td>
                  <td><code>{c.scheduleLabel ?? c.schedule ?? "—"}</code></td>
                  <td>{c.scheduleKind === "interval" ? "every " + (c.intervalSeconds ?? "?") + " s" : t(c.nextDueAt)}</td>
                  <td>{t(c.lastSuccessAt)}</td>
                </tr>
              ))}
            </table>
          </>
        );
      })}
      {groups.size === 0 ? <p class="muted">No checks yet.</p> : null}
    </Layout>
  );
};

export const CheckPage: FC<{ check: Check; thresholds: Thresholds; attempts: Attempt[]; incidents: Incident[]; now: string }> = ({
  check: c,
  thresholds: th,
  attempts,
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
    <Layout title={c.jobKey}>
      <h1>
        {c.jobKey} <State s={stateOf(c, open, now)} />
      </h1>
      <p class="muted">{c.key}</p>
      {warnings.length ? <ul>{warnings.map((w) => <li class="s-paused">{w}</li>)}</ul> : null}
      <table>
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
        Override late after <input type="number" min="1" name="grace" value={c.graceOverrideSeconds ?? ""} /> s,
        stuck after <input type="number" min="1" name="runtime" value={c.runtimeOverrideSeconds ?? ""} /> s{" "}
        <button>Save</button> <span class="muted">(empty clears)</span>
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
                <form class="inline" method="post" action={`/incidents/${encodeURIComponent(i.id)}/dismiss`}><button>Dismiss</button></form>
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
  <Layout title="Health">
    <h1>Health</h1>
    {h.flash ? <p><b>{h.flash}</b></p> : null}
    <table>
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
