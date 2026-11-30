-- Cronmonitor schema (spec §5, plan 1.2).
--
-- Concurrency (plan 1.8): every writer commits one db.batch() whose first
-- statement asserts that every row it read is still at the version it read,
-- by inserting into fence_asserts. A stale read fails the CHECK, and D1 rolls
-- the whole batch back. checks, incidents, sources and reporters carry a
-- `version` that every write bumps. Attempts are covered by their check's
-- version: every attempt write also bumps the check.

-- Commit fence. The batch deletes its row again, so the table stays empty.
CREATE TABLE fence_asserts (ok INTEGER NOT NULL CHECK (ok = 1));

CREATE TABLE checks (
  key              TEXT PRIMARY KEY,          -- cluster/namespace/source/job_key
  cluster          TEXT NOT NULL,
  namespace        TEXT NOT NULL,
  source           TEXT NOT NULL CHECK (source IN ('sidekiq_cron', 'sidekiq_scheduler', 'solid_queue', 'k8s')),
  job_key          TEXT NOT NULL,

  -- What the source told us (overwritten by sync). schedule_kind IS NULL means
  -- 'unregistered': created by a ping before any sync, never evaluated.
  schedule_kind    TEXT CHECK (schedule_kind IN ('cron', 'interval', 'manual')),
  schedule         TEXT,
  time_zone        TEXT NOT NULL DEFAULT 'UTC',
  schedule_label   TEXT,
  job_class        TEXT,
  interval_seconds INTEGER,
  source_max_runtime_seconds INTEGER,         -- k8s activeDeadlineSeconds
  gem_grace_seconds        INTEGER,
  gem_max_runtime_seconds  INTEGER,
  source_paused    INTEGER NOT NULL DEFAULT 0,
  source_next_due_at TEXT,
  source_info      TEXT,                      -- JSON: warnings, k8s lastSuccessfulTime
  last_scheduled_at TEXT,                     -- k8s lastScheduleTime (unknown_outcome, §10)
  last_boot_sync_at TEXT,
  missing_since    TEXT,

  -- Set in the dashboard; sync never touches these.
  paused_until     TEXT,                      -- NULL | ISO time | 'forever'
  grace_override_seconds   INTEGER,
  runtime_override_seconds INTEGER,

  -- Schedule tracking.
  next_due_at      TEXT,                      -- cron kind: the occurrence we wait on
  eval_from        TEXT,                      -- interval kind: re-base point (resume, late)
  last_start_at    TEXT,
  last_success_at  TEXT,

  -- Dashboard summary only; never used to decide alerts.
  latest_attempt_id TEXT,
  latest_started_at TEXT,
  latest_outcome   TEXT,
  last_error       TEXT,

  version          INTEGER NOT NULL DEFAULT 0,
  last_transition  TEXT,
  first_seen_at    TEXT NOT NULL,
  last_synced_at   TEXT,                      -- NULL while unregistered
  retired_at       TEXT
);
CREATE INDEX checks_by_source ON checks (cluster, namespace, source);

CREATE TABLE attempts (
  check_key   TEXT NOT NULL,
  attempt_id  TEXT NOT NULL,                  -- gem: UUID per execution; k8s: Job uid
  jid         TEXT,
  occurrence  TEXT NOT NULL,                   -- scheduled time served; started_at if unknown
  started_at  TEXT,
  finished_at TEXT,
  outcome     TEXT NOT NULL CHECK (outcome IN ('running', 'success', 'failure', 'abandoned', 'unknown')),
  final       INTEGER,                        -- failure only: 1 = no more retries
  error       TEXT,
  PRIMARY KEY (check_key, attempt_id),
  -- A failure always says whether it was final; promotion (§7.5) matches final = 0.
  CHECK ((outcome = 'failure') = (final IS NOT NULL) AND (final IS NULL OR final IN (0, 1)))
);
CREATE INDEX attempts_by_occurrence ON attempts (check_key, occurrence);
CREATE INDEX attempts_by_started ON attempts (started_at);
-- Stuck candidates for the tick (plan 2.4): never a scan of all attempts.
CREATE INDEX attempts_unresolved ON attempts (check_key, occurrence, started_at)
  WHERE outcome = 'running' OR (outcome = 'failure' AND final = 0);

CREATE TABLE incidents (
  id           TEXT PRIMARY KEY,
  check_key    TEXT,                          -- NULL for source- and cluster-level incidents
  cluster      TEXT NOT NULL,
  namespace    TEXT,                          -- NULL for reporter_quiet (cluster-level)
  scope        TEXT NOT NULL,                 -- check key, 'cluster/namespace/source' or cluster
  kind         TEXT NOT NULL CHECK (kind IN
                 ('late', 'stuck', 'failing', 'unknown_outcome', 'schedule_removed', 'reporter_quiet')),
  subject      TEXT NOT NULL,                 -- the occurrence, or '' for source/cluster level
  incident_key TEXT NOT NULL,                 -- scope || '|' || kind || '|' || subject
  opened_at    TEXT NOT NULL,
  alert_sent_at    TEXT,
  last_reminder_at TEXT,
  closed_at    TEXT,
  close_reason TEXT CHECK (close_reason IN ('recovered', 'finished', 'retired', 'dismissed')),
  detail       TEXT,                          -- JSON: error, omitted jobs, revision, hostname
  version      INTEGER NOT NULL DEFAULT 0
);
-- Not UNIQUE over nullable columns: SQLite treats NULLs as distinct.
CREATE UNIQUE INDEX one_open_incident ON incidents (incident_key) WHERE closed_at IS NULL;
CREATE INDEX incidents_by_check ON incidents (check_key, closed_at);
CREATE INDEX incidents_by_closed ON incidents (closed_at);

-- Outbox (spec §8, plan 2.5). Written in the incident's batch, sent by the tick.
CREATE TABLE alerts (
  id            TEXT PRIMARY KEY,
  incident_id   TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('open', 'reminder', 'recovery')),
  cluster       TEXT NOT NULL,
  namespace     TEXT,                         -- grouping key; NULL for cluster-level
  created_at    TEXT NOT NULL,
  next_attempt_at TEXT NOT NULL,              -- not sent before this (10-min hold, backoff)
  sent_at       TEXT,
  dead_at       TEXT,                         -- gave up after 24 h of failures
  dropped_at    TEXT,                         -- incident closed before it was sent
  send_attempts INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  claimed_until TEXT,
  claim_token   TEXT,
  payload       TEXT
);
-- One opening alert and one recovery per incident. Reminders repeat, so they
-- are left out of the index.
CREATE UNIQUE INDEX one_alert_per_kind ON alerts (incident_id, kind) WHERE kind <> 'reminder';
CREATE INDEX alerts_unsent ON alerts (sent_at, next_attempt_at);
CREATE INDEX alerts_by_incident ON alerts (incident_id);

CREATE TABLE syncs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  cluster     TEXT NOT NULL,
  namespace   TEXT NOT NULL,
  source      TEXT NOT NULL,
  received_at TEXT NOT NULL,
  revision    TEXT,
  hostname    TEXT,
  boot        INTEGER NOT NULL DEFAULT 0,
  job_keys    TEXT NOT NULL                   -- JSON array
);
CREATE INDEX syncs_by_source ON syncs (cluster, namespace, source, received_at);
CREATE INDEX syncs_by_received ON syncs (received_at);

-- One row per (cluster, namespace, source): the sync fence (plan 1.9).
CREATE TABLE sources (
  cluster        TEXT NOT NULL,
  namespace      TEXT NOT NULL,
  source         TEXT NOT NULL,
  version        INTEGER NOT NULL DEFAULT 0,
  last_sync_at   TEXT,
  last_revision  TEXT,
  last_hostname  TEXT,
  PRIMARY KEY (cluster, namespace, source)
);

-- One row per cluster reporter (spec §7.4): staleness is per cluster.
CREATE TABLE reporters (
  cluster        TEXT PRIMARY KEY,
  version        INTEGER NOT NULL DEFAULT 0,
  last_report_at TEXT,
  stale_since    TEXT,
  last_counts    TEXT                         -- JSON: items seen in the last report
);

-- Health page: last tick, watchdog status.
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE audit (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL,
  email     TEXT NOT NULL,
  action    TEXT NOT NULL,
  check_key TEXT,
  detail    TEXT
);
