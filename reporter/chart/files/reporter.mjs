// cronmonitor-reporter: reports a cluster's CronJobs and their Jobs to
// cronmonitor every 60 s (spec §10, plan 4.1). No dependencies: Node's own
// fetch, the pod's service-account token, NODE_EXTRA_CA_CERTS for the API CA.
//
// Fail closed (Gate 2 #2): a report is published only if every page of both
// listings succeeded. Any error, timeout or non-200 page discards the whole
// poll, publishes nothing and leaves the liveness marker alone, so both the
// worker's reporter_quiet and the pod's livenessProbe see the problem.
//
// Config (env):
//   CRONMONITOR_URL        https://cron.atto.dev
//   CRONMONITOR_SECRET     bearer secret
//   CRONMONITOR_CLUSTER    cluster name, e.g. attopartners
//   STAGING_RULE           JSON: {"skipTolerations":[{"key":"…","value":"…"}]}; {} skips nothing
//   INTERVAL_SECONDS       60
//   LIVENESS_FILE          /var/run/cronmonitor/last-success
//   KUBE_API_URL           default https://$KUBERNETES_SERVICE_HOST:$KUBERNETES_SERVICE_PORT
//   KUBE_TOKEN_FILE        default /var/run/secrets/kubernetes.io/serviceaccount/token
import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const IGNORE_ANNOTATION = "cronmonitor.atto.dev/ignore";
export const SCHEDULED_ANNOTATION = "batch.kubernetes.io/cronjob-scheduled-timestamp";
const PAGE_LIMIT = 500;

const log = (event, fields = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));

export function config(env = process.env) {
  const rule = env.STAGING_RULE ? JSON.parse(env.STAGING_RULE) : {};
  return {
    url: (env.CRONMONITOR_URL ?? "https://cron.atto.dev").replace(/\/$/, ""),
    secret: env.CRONMONITOR_SECRET ?? "",
    cluster: env.CRONMONITOR_CLUSTER ?? "",
    stagingRule: { skipTolerations: Array.isArray(rule.skipTolerations) ? rule.skipTolerations : [] },
    // A bad value must not become a tight loop: 10 s to 10 min, else 60 s.
    intervalMs: (Number.isFinite(Number(env.INTERVAL_SECONDS)) ? Math.min(600, Math.max(10, Number(env.INTERVAL_SECONDS))) : 60) * 1000,
    livenessFile: env.LIVENESS_FILE ?? "/var/run/cronmonitor/last-success",
    kubeUrl: env.KUBE_API_URL ?? `https://${env.KUBERNETES_SERVICE_HOST}:${env.KUBERNETES_SERVICE_PORT ?? 443}`,
    tokenFile: env.KUBE_TOKEN_FILE ?? "/var/run/secrets/kubernetes.io/serviceaccount/token",
  };
}

/** Every item of a paginated list, or a thrown error if any page fails. */
export async function listAll(fetchFn, base, path, token, timeoutMs = 20_000) {
  const items = [];
  let cont = "";
  do {
    const q = new URLSearchParams({ limit: String(PAGE_LIMIT) });
    if (cont) q.set("continue", cont);
    const res = await fetchFn(`${base}${path}?${q}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`${path}: HTTP ${res.status}`);
    }
    const body = await res.json();
    if (!Array.isArray(body.items)) throw new Error(`${path}: no items`);
    items.push(...body.items);
    cont = body.metadata?.continue ?? "";
  } while (cont);
  return items;
}

const tolerates = (tolerations, rule) =>
  (tolerations ?? []).some((t) => t.key === rule.key && (rule.value === undefined || t.value === rule.value));

/**
 * Whether a CronJob is reported: not staging (per the cluster's rule), not ignored. A suspended
 * CronJob is reported with `suspend: true`, so the worker pauses its check: left out, it would
 * read as removed and retire after 7 days.
 */
export function included(cj, stagingRule) {
  if (cj.metadata?.annotations?.[IGNORE_ANNOTATION] === "true") return false;
  const tolerations = cj.spec?.jobTemplate?.spec?.template?.spec?.tolerations;
  return !stagingRule.skipTolerations.some((r) => tolerates(tolerations, r));
}

const isoOrNull = (v) => (v ? new Date(v).toISOString() : null);

/**
 * The occurrence a Job serves: the scheduled-timestamp annotation (k8s 1.28+), else the name suffix in Unix
 * minutes. A suffix that would put the occurrence after the Job was created isn't the controller's: a Job made
 * by hand (`kubectl create job --from=cronjob/…`) often carries Unix seconds. Its occurrence is unknown (null).
 */
export function occurrenceOf(job, cronjobName, now = Date.now()) {
  const ann = job.metadata?.annotations?.[SCHEDULED_ANNOTATION];
  if (ann && !Number.isNaN(Date.parse(ann))) return new Date(ann).toISOString();
  const name = job.metadata?.name ?? "";
  const prefix = `${cronjobName}-`;
  if (name.startsWith(prefix)) {
    const suffix = name.slice(prefix.length);
    if (/^\d{6,10}$/.test(suffix)) {
      const at = Number(suffix) * 60_000;
      const created = Date.parse(job.metadata?.creationTimestamp ?? "");
      if (at <= (Number.isNaN(created) ? now : created) + 60_000) return new Date(at).toISOString();
    }
  }
  return null;
}

/** Spec §10 rule 1: only Job conditions decide the outcome. */
export function statusOf(job) {
  const conds = job.status?.conditions ?? [];
  const on = (type) => conds.find((c) => c.type === type && c.status === "True");
  if (on("Complete")) return { status: "success", reason: null, at: isoOrNull(job.status?.completionTime ?? on("Complete").lastTransitionTime) };
  const failed = on("Failed");
  if (failed) return { status: "failure", reason: failed.reason ?? "Failed", at: isoOrNull(failed.lastTransitionTime) };
  return { status: "running", reason: null, at: null };
}

/** The report body for one poll (worker: src/api/report.ts). */
export function buildReport(cluster, cronjobsRaw, jobsRaw, stagingRule) {
  const cronjobs = [];
  const keep = new Set();
  for (const cj of cronjobsRaw) {
    if (!included(cj, stagingRule)) continue;
    const ns = cj.metadata.namespace;
    const name = cj.metadata.name;
    keep.add(`${ns}/${name}`);
    const warnings = [];
    if (cj.spec?.successfulJobsHistoryLimit === 0) warnings.push("successfulJobsHistoryLimit is 0: successes can't be observed");
    if (cj.spec?.failedJobsHistoryLimit === 0) warnings.push("failedJobsHistoryLimit is 0: failures can't be observed");
    cronjobs.push({
      namespace: ns,
      name,
      schedule: cj.spec.schedule,
      time_zone: cj.spec.timeZone ?? "UTC",
      suspend: cj.spec?.suspend === true,
      active_deadline_seconds: cj.spec?.jobTemplate?.spec?.activeDeadlineSeconds ?? null,
      last_schedule_time: isoOrNull(cj.status?.lastScheduleTime),
      last_successful_time: isoOrNull(cj.status?.lastSuccessfulTime),
      warnings,
    });
  }
  const jobs = [];
  for (const job of jobsRaw) {
    const owner = (job.metadata?.ownerReferences ?? []).find((o) => o.kind === "CronJob");
    if (!owner) continue;
    const ns = job.metadata.namespace;
    if (!keep.has(`${ns}/${owner.name}`)) continue;
    const s = statusOf(job);
    jobs.push({
      namespace: ns,
      cronjob: owner.name,
      uid: job.metadata.uid,
      name: job.metadata.name,
      scheduled_at: occurrenceOf(job, owner.name),
      start_time: isoOrNull(job.status?.startTime ?? job.metadata?.creationTimestamp),
      completion_time: s.status === "running" ? null : s.at,
      status: s.status,
      reason: s.reason,
    });
  }
  return { cluster, complete: true, counts: { cronjobs: cronjobs.length, jobs: jobs.length }, cronjobs, jobs };
}

/**
 * One poll: list both, build, post, mark. Returns "posted" or throws. Nothing
 * is posted unless both listings completed.
 */
export async function pollOnce(cfg, fetchFn = fetch, { readToken = () => readFile(cfg.tokenFile, "utf8"), mark = (p, t) => writeFile(p, t) } = {}) {
  const token = (await readToken()).trim();
  const [cronjobs, jobs] = await Promise.all([
    listAll(fetchFn, cfg.kubeUrl, "/apis/batch/v1/cronjobs", token),
    listAll(fetchFn, cfg.kubeUrl, "/apis/batch/v1/jobs", token),
  ]);
  const report = buildReport(cfg.cluster, cronjobs, jobs, cfg.stagingRule);
  const res = await fetchFn(`${cfg.url}/api/v1/report`, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.secret}`, "content-type": "application/json" },
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`report: HTTP ${res.status} ${text.slice(0, 200)}`);
  await mark(cfg.livenessFile, new Date().toISOString());
  return { posted: true, cronjobs: report.counts.cronjobs, jobs: report.counts.jobs };
}

export async function main() {
  const cfg = config();
  if (!cfg.cluster || !cfg.secret) {
    log("misconfigured", { missing: [!cfg.cluster && "CRONMONITOR_CLUSTER", !cfg.secret && "CRONMONITOR_SECRET"].filter(Boolean) });
  }
  for (;;) {
    try {
      const r = await pollOnce(cfg);
      log("reported", r);
    } catch (err) {
      log("poll_failed", { error: String(err?.message ?? err) });
    }
    await new Promise((r) => setTimeout(r, cfg.intervalMs));
  }
}

// Run only as the entry point (also when started through a symlink).
const entry = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
if (import.meta.url === entry) main();
