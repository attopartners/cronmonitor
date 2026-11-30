import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const CHART = new URL("../chart", import.meta.url).pathname;
const render = (cluster) => execFileSync("helm", ["template", "r", CHART, "--namespace", "cronmonitor", "--set", `cluster=${cluster}`], { encoding: "utf8" });

describe("chart", () => {
  it("helm template renders for both cluster values", () => {
    for (const cluster of ["attopartners", "other-cluster"]) {
      const out = render(cluster);
      assert.match(out, new RegExp(`name: CRONMONITOR_CLUSTER, value: "${cluster}"`));
      for (const kind of ["ConfigMap", "ServiceAccount", "ClusterRole", "ClusterRoleBinding", "Deployment"]) assert.match(out, new RegExp(`^kind: ${kind}$`, "m"));
      assert.match(out, /readOnlyRootFilesystem: true/);
      assert.match(out, /mountPath: \/var\/run\/cronmonitor/);
      assert.match(out, /emptyDir:/);
      assert.match(out, /fsGroup: 1000/);
      assert.match(out, /image: node:22-alpine/);
    }
    assert.throws(() => execFileSync("helm", ["template", "r", CHART], { stdio: "pipe" }), /values.cluster is required/);
  });

  it("DopplerSecret is opt-in and syncs only the one key", () => {
    assert.doesNotMatch(render("attopartners"), /kind: DopplerSecret/);
    const out = execFileSync("helm", ["template", "r", CHART, "--namespace", "cronmonitor", "--set", "cluster=other-cluster", "--set", "doppler.config=prd"], { encoding: "utf8" });
    const doc = out.split(/^---$/m).find((d) => /kind: DopplerSecret/.test(d));
    assert.match(doc, /secrets:\n    - CRONMONITOR_SECRET\n/);
    assert.match(doc, /namespace: cronmonitor\n/);
  });

  it("RBAC has no verbs beyond get/list", () => {
    const role = render("attopartners").split(/^---$/m).find((d) => /^kind: ClusterRole$/m.test(d));
    const verbs = [...role.matchAll(/verbs: \[(.*?)\]/g)].flatMap((m) => m[1].split(",").map((v) => v.trim().replaceAll('"', "")));
    assert.deepEqual([...new Set(verbs)].sort(), ["get", "list"]);
    const resources = [...role.matchAll(/resources: \[(.*?)\]/g)].flatMap((m) => m[1].split(",").map((v) => v.trim().replaceAll('"', "")));
    assert.deepEqual(resources.sort(), ["cronjobs", "jobs"]);
    assert.match(role, /apiGroups: \["batch"\]/);
  });

  const docker = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
  it("gate2#4: docker run --read-only --user 1000 with a tmpfs at /var/run/cronmonitor against a stub API → marker written, probe command exits 0", { skip: !docker && "docker unavailable" }, async () => {
    // The probe command exactly as the chart renders it.
    const probe = JSON.parse(render("attopartners").match(/command: (\["node", "-e", .*\])/)[1]);
    let reports = 0;
    const server = createServer((req, res) => {
      const path = new URL(req.url, "http://x").pathname;
      if (path === "/apis/batch/v1/cronjobs" || path === "/apis/batch/v1/jobs") return res.end(JSON.stringify({ items: [], metadata: {} }));
      if (path === "/api/v1/report") {
        reports++;
        return res.end("{}");
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise((r) => server.listen(0, "0.0.0.0", r));
    const port = server.address().port;
    const dir = mkdtempSync(join(tmpdir(), "reporter-"));
    writeFileSync(join(dir, "token"), "tok");
    const script = readFileSync(new URL("../chart/files/reporter.mjs", import.meta.url));
    writeFileSync(join(dir, "reporter.mjs"), script);
    // The container runs as uid 1000; on Linux the runner owns this dir, mode 700.
    chmodSync(dir, 0o755);
    for (const f of ["token", "reporter.mjs"]) chmodSync(join(dir, f), 0o644);
    const shellProbe = probe.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
    try {
      // Async: the stub server runs in this process and must keep answering.
      const run = await new Promise((resolve) => {
        const p = spawn(
          "docker",
          [
            "run", "--rm", "--read-only", "--user", "1000:1000",
            "--tmpfs", "/var/run/cronmonitor:uid=1000,gid=1000,mode=0755",
            "--add-host", "host.docker.internal:host-gateway",
            "-v", `${dir}:/app:ro`,
            "-e", `KUBE_API_URL=http://host.docker.internal:${port}`,
            "-e", `CRONMONITOR_URL=http://host.docker.internal:${port}`,
            "-e", "CRONMONITOR_CLUSTER=attopartners", "-e", "CRONMONITOR_SECRET=s",
            "-e", "KUBE_TOKEN_FILE=/app/token", "-e", "INTERVAL_SECONDS=1",
            "-e", "LIVENESS_FILE=/var/run/cronmonitor/last-success",
            "node:22-alpine", "sh", "-c",
            `node /app/reporter.mjs & P=$!; sleep 4; ${shellProbe}; R=$?; ls -l /var/run/cronmonitor; kill $P; exit $R`,
          ],
        );
        let stdout = "";
        let stderr = "";
        p.stdout.on("data", (d) => (stdout += d));
        p.stderr.on("data", (d) => (stderr += d));
        const timer = setTimeout(() => p.kill(), 60_000);
        p.on("close", (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      });
      assert.equal(run.status, 0, `probe failed:\n${run.stdout}\n${run.stderr}`);
      assert.match(run.stdout, /last-success/);
      assert.ok(reports >= 1, "no report reached the stub");
    } finally {
      server.close();
    }
  });
});
