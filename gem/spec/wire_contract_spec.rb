# frozen_string_literal: true

require "spec_helper"

# The gem's real sync and ping bodies, exactly as built for the transport,
# pinned to spec/fixtures/wire.golden.json. The worker's contract test runs
# every entry through parseSync / parsePing, so a field the worker would
# refuse (a jid that isn't a string, say) fails one side or the other.
#
# Entries are keyed "<leg>/<case>": each Appraisal leg checks the cases its
# scheduler can produce, since versions differ in small ways the worker must
# accept (Solid Queue 1.1 says "UTC" where 1.7 says "Etc/UTC"). To
# regenerate, run every leg with UPDATE_GOLDEN=1, one after another: each
# merges its own entries into the file, keys sorted.
#
# Values that change from run to run are replaced by fixed ones of the same
# type, so a wrong type still shows.
module WireGolden
  PATH = ENV["WIRE_GOLDEN_PATH"] || File.expand_path("fixtures/wire.golden.json", __dir__)
  SIDEKIQ_PINGS = %w[sidekiq_failure_nonfinal_ping sidekiq_failure_final_ping success_ping].freeze
  LEG_CASES = {
    "cron_old" => ["sidekiq_cron_sync", *SIDEKIQ_PINGS],
    "cron_new" => ["sidekiq_cron_sync", *SIDEKIQ_PINGS],
    "scheduler_old" => ["sidekiq_scheduler_interval_sync", *SIDEKIQ_PINGS],
    "scheduler_new" => ["sidekiq_scheduler_interval_sync", *SIDEKIQ_PINGS],
    "sq_old" => %w[solid_queue_sync solid_queue_start_ping],
    "sq_new" => %w[solid_queue_sync solid_queue_start_ping],
  }.freeze

  # The Appraisal leg this run is, from its gemfile; nil for the plain bundle.
  def self.leg
    name = File.basename(ENV["BUNDLE_GEMFILE"].to_s, ".gemfile")
    LEG_CASES.key?(name) ? name : nil
  end
  FIXED = {
    "attempt_id" => "00000000-0000-4000-8000-000000000001",
    "at" => "2026-12-01T07:00:01.000Z",
    "hostname" => "app-sidekiq-7d9f6c8b5-x2x9q",
    "jid" => "jid-1",
  }.freeze

  module_function

  # Set and non-empty (bin/leg passes it through to docker as "" when unset).
  def updating?
    !ENV["UPDATE_GOLDEN"].to_s.empty?
  end

  def load
    File.exist?(PATH) ? JSON.parse(File.read(PATH)) : {}
  end

  def normalize(value)
    case value
    when Hash then value.each_with_object({}) { |(k, v), h| h[k] = FIXED.key?(k) && v.is_a?(String) ? FIXED[k] : normalize(v) }
    when Array then value.map { |v| normalize(v) }
    else value
    end
  end

  def record(name, body)
    data = load
    data[name] = body
    File.write(PATH, JSON.pretty_generate(data.sort.to_h) + "\n")
  end
end

RSpec.describe "wire contract with the worker" do
  let(:transport) { FakeTransport.new }
  let(:now) { Time.utc(2026, 11, 30, 8) }
  let(:tag) do
    { "key" => "send_digest", "source" => "sidekiq_cron",
      "occurrence" => "2026-12-01T07:00:00Z", "next_due_at" => "2026-12-02T07:00:00Z" }
  end

  before do
    stub_const("ENV", ENV.to_h.merge("CRONMONITOR_SECRET" => "s", "ATTO_NAMESPACE" => "example-app",
                                     "SENTRY_RELEASE" => "rev-1a2b3c", "TZ" => nil))
    as_production
    AttoCronmonitor.transport_override = transport
  end

  # Compare with (or, with UPDATE_GOLDEN, write into) the golden file.
  def matches_golden(kase, raw)
    skip "not an Appraisal leg" unless WireGolden.leg
    name = "#{WireGolden.leg}/#{kase}"
    body = WireGolden.normalize(JSON.parse(JSON.generate(raw)))
    if WireGolden.updating?
      WireGolden.record(name, body)
    else
      expect(WireGolden.load[name]).to eq(body), "#{name} differs from #{WireGolden::PATH} (UPDATE_GOLDEN=1 to regenerate)"
    end
  end

  it "wire: the golden file has every case of every leg" do
    skip "regenerating" if WireGolden.updating?
    expected = WireGolden::LEG_CASES.flat_map { |leg, cases| cases.map { |c| "#{leg}/#{c}" } }
    expect(WireGolden.load.keys.sort).to eq(expected.sort)
  end

  it "wire: sidekiq_cron_sync", :sidekiq, :sidekiq_cron do
    Sidekiq::Cron::Job.create(name: "send_digest", cron: "0 7 * * *", class: "DigestJob")
    Sidekiq::Cron::Job.create(name: "every_five", cron: "*/5 * * * *", class: "PollJob")
    Sidekiq::Cron::Job.find("every_five").disable!
    AttoCronmonitor.configure { |c| c.job "send_digest", grace: 1800, max_runtime: 7200 }
    body = AttoCronmonitor::Syncer.payload_for(AttoCronmonitor::Schedules::SidekiqCron, boot: true, now: now)
    body["jobs"].sort_by! { |j| j["key"] }
    matches_golden("sidekiq_cron_sync", body)
  end

  it "wire: sidekiq_scheduler_interval_sync", :sidekiq, :sidekiq_scheduler do
    sched = SidekiqScheduler::Scheduler.new
    sched.enabled = true
    SidekiqScheduler::Scheduler.instance = sched
    Sidekiq.schedule = {
      "poll" => { "every" => ["15m", { "first_in" => "1m" }], "class" => "PollJob" },
      "nightly" => { "cron" => "0 3 * * *", "class" => "NightlyJob" },
    }
    body = AttoCronmonitor::Syncer.payload_for(AttoCronmonitor::Schedules::SidekiqScheduler, boot: false, now: now)
    body["jobs"].sort_by! { |j| j["key"] }
    matches_golden("sidekiq_scheduler_interval_sync", body)
  ensure
    SidekiqScheduler::Scheduler.instance = nil if defined?(SidekiqScheduler)
  end

  describe "Solid Queue", :solid_queue do
    before do
      SolidQueueApp.reset!
      AttoCronmonitor::Tagging::SolidQueueLookup.reset!
      SolidQueue::RecurringTask.create!(key: "nightly_report", schedule: "0 3 * * *", class_name: "SqTaggedJob", static: true)
      SolidQueue::RecurringTask.create!(key: "cleanup", schedule: "*/15 * * * *", command: "1 + 1", static: true)
    end

    it "wire: solid_queue_sync" do
      body = AttoCronmonitor::Syncer.payload_for(AttoCronmonitor::Schedules::SolidQueue, boot: true, now: now)
      body["jobs"].sort_by! { |j| j["key"] }
      matches_golden("solid_queue_sync", body)
    end

    it "wire: solid_queue_start_ping (jid from an Integer job id)" do
      AttoCronmonitor::Tagging.install!
      AttoCronmonitor::Reporting.install!
      SolidQueue::RecurringTask.find_by(key: "nightly_report").enqueue(at: Time.utc(2026, 12, 1, 3))
      job = SolidQueue::Job.last
      ActiveJob::Base.execute(job.arguments.merge("provider_job_id" => job.id))
      path, start = transport.deliveries.first
      expect(path).to eq("/api/v1/ping")
      expect(start["jid"]).to eq(job.id.to_s)
      matches_golden("solid_queue_start_ping", start)
    end
  end

  describe "Sidekiq pings", :sidekiq do
    before do
      AttoCronmonitor::Tagging.install!
      AttoCronmonitor::Reporting.install!
    end

    def process(klass, msg)
      worker = klass.new
      worker.jid = msg["jid"]
      chain = Sidekiq.respond_to?(:default_configuration) ? Sidekiq.default_configuration.server_middleware : Sidekiq.server_middleware
      chain.invoke(worker, msg, "default") { worker.perform }
    end

    def msg(klass, **extra)
      { "class" => klass.name, "jid" => "b1f2c3d4e5", "args" => [], "queue" => "default", "cronmonitor" => tag }
        .merge(extra.transform_keys(&:to_s))
    end

    it "wire: sidekiq_failure_nonfinal_ping and sidekiq_failure_final_ping" do
      expect { process(PlainFailingWorker, msg(PlainFailingWorker, retry: true)) }.to raise_error(IOError)
      matches_golden("sidekiq_failure_nonfinal_ping", transport.pings.last)
      expect { process(PlainFailingWorker, msg(PlainFailingWorker, retry: false)) }.to raise_error(IOError)
      matches_golden("sidekiq_failure_final_ping", transport.pings.last)
    end

    it "wire: success_ping" do
      process(PlainOkWorker, msg(PlainOkWorker, retry: true))
      matches_golden("success_ping", transport.pings.last)
    end
  end
end
