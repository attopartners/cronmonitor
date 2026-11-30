# cronmonitor

Watches scheduled jobs on Atto Partners' Kubernetes clusters and alerts in Slack
when one is late, stuck, failing or removed from its schedule.

| Part | What it does |
|---|---|
| `worker/` | Cloudflare Worker (Hono, D1) at `cron.atto.dev`: ingest API, a one-minute evaluation tick, the Slack outbox and the dashboard (behind Cloudflare Access). |
| `gem/` | `atto_cronmonitor`, for Rails apps: syncs the schedule from sidekiq-cron, sidekiq-scheduler or Solid Queue and reports each scheduled run's start and outcome. |
| `reporter/` | A Helm chart and a dependency-free Node script that reports each cluster's CronJobs and their Jobs to the worker. |

## Tests

- **Worker:** `cd worker && npm ci && npm test && npm run typecheck` (Node 24, see `mise.toml`). Runs against D1 in miniflare.
- **Gem:** one Appraisal leg per supported scheduler range: `REDIS_URL=redis://127.0.0.1:6379/15 gem/bin/leg <leg>`, where `<leg>` is `cron_old`, `cron_new`, `scheduler_old`, `scheduler_new`, `sq_old` or `sq_new`. The Ruby 2.7 legs run in docker.
- **Reporter:** `cd reporter && npm test` (needs `helm`; the liveness test also needs docker).

CI runs all three on every pull request.
