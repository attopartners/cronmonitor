// Slack Block Kit rendering for one group of alerts (one namespace, one tick).
import { ms } from "../domain/time";
import type { AlertKind, Check, Incident } from "../domain/types";

export interface AlertItem {
  id: string;
  kind: AlertKind;
  incident: Incident;
  check: Check | null;
}

export function duration(fromIso: string, toIso: string): string {
  const mins = Math.max(0, Math.round((ms(toIso) - ms(fromIso)) / 60000));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  return [d && `${d} d`, h && `${h} h`, (m || (!d && !h)) && `${m} m`].filter(Boolean).join(" ");
}

/** "Tue 1 Dec 07:00 UTC" */
export function when(t: string | null | undefined): string {
  if (!t) return "never";
  const d = new Date(t);
  const day = d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  return `${day} ${d.toISOString().slice(11, 16)} UTC`;
}

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const str = (v: unknown) => (typeof v === "string" ? v : "");

function what(i: Incident, check: Check | null, now: string): string {
  const d = i.detail ?? {};
  switch (i.kind) {
    case "late": {
      const missed = typeof d.missed === "number" ? d.missed : 1;
      const late = missed > 1
        ? `still late (${missed} occurrences missed since ${when(i.subject)})`
        : `late: due ${when(i.subject)}, no start seen`;
      // The gem syncs this scheduler but can't report its runs (spec §9.2), so "late" is expected.
      const unsupported = check?.sourceInfo?.unsupported;
      return unsupported
        ? `${late}\n      Likely cause: ${esc(unsupported)} is outside the gem's tested range; runs aren't being reported.`
        : late;
    }
    case "stuck":
      return `running for ${duration(str(d.firstStartedAt) || i.subject, now)} (occurrence ${when(i.subject)}) without finishing`;
    case "failing":
      return `failed (occurrence ${when(i.subject)}): \`${esc(str(d.error).slice(0, 300) || "no error message")}\``;
    case "unknown_outcome":
      return `scheduled at ${when(i.subject)}, no Job seen, outcome unknown`;
    case "schedule_removed": {
      const jobs = Array.isArray(d.jobs) ? (d.jobs as string[]) : [];
      return `removed from the schedule in revision \`${esc(str(d.revision) || "?")}\` (${esc(str(d.hostname) || "?")}): ${jobs.map((j) => `*${esc(j)}*`).join(", ")}. If that was deliberate, nothing needs doing; ${jobs.length === 1 ? "it retires" : "they retire"} on ${when(str(d.retireAt))}.`;
    }
    case "reporter_quiet":
      return `the k8s reporter has sent nothing since ${when(str(d.lastReportAt))}; this cluster's CronJobs aren't being checked`;
  }
}

function line(a: AlertItem, baseUrl: string, now: string): string {
  const i = a.incident;
  const c = a.check;
  const name = c ? `<${baseUrl}/checks/${encodeURIComponent(c.key)}|*${esc(c.jobKey)}*>` : "";
  if (a.kind === "recovery") {
    const verb =
      i.kind === "schedule_removed" ? "back in the schedule"
      : i.kind === "reporter_quiet" ? "reporter reporting again"
      : i.kind === "unknown_outcome" ? "Job seen, outcome known"
      : i.closeReason === "finished" ? "finished"
      : "recovered";
    return `:white_check_mark: ${name} ${verb} after ${duration(i.openedAt, i.closedAt ?? now)}`.trim();
  }
  const prefix = a.kind === "reminder" ? ":repeat: still open — " : ":red_circle: ";
  const tail = c
    ? `\n      last success ${when(c.lastSuccessAt)} · ${esc(c.scheduleLabel ?? c.schedule ?? "no schedule")}`
    : "";
  return `${prefix}${name}${name ? " " : ""}${what(i, c, now)}${tail}`;
}

export function render(cluster: string, namespace: string | null, items: AlertItem[], baseUrl: string, now: string) {
  const where = namespace ? `${cluster}/${namespace}` : cluster;
  const problems = items.filter((a) => a.kind !== "recovery").length;
  const headline = problems === 0 ? `${where}: recovered` : `${where}: ${problems} scheduled-job problem${problems === 1 ? "" : "s"}`;
  const revision = items.find((a) => a.check?.source !== "k8s" && a.incident.detail?.revision);
  return {
    text: headline,
    blocks: [
      { type: "header", text: { type: "plain_text", text: headline.slice(0, 150) } },
      ...chunk(items.map((a) => line(a, baseUrl, now)), 10).map((lines) => ({
        type: "section",
        text: { type: "mrkdwn", text: lines.join("\n").slice(0, 2900) },
      })),
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: `<${baseUrl}/?ns=${encodeURIComponent(where)}|Open in cronmonitor>${revision ? ` · release ${esc(str(revision.incident.detail?.revision))}` : ""}` }],
      },
    ],
  };
}

function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** POST to the incoming webhook. Throws on anything but 2xx, or after 10 s. */
export async function post(webhook: string, body: unknown, fetchFn: typeof fetch = fetch): Promise<void> {
  const res = await fetchFn(webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Slack ${res.status}: ${(await res.text()).slice(0, 200)}`);
}
