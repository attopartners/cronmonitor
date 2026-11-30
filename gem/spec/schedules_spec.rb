# frozen_string_literal: true

require "spec_helper"

NOW = Time.utc(2026, 11, 30, 8, 0, 0) # a Monday

RSpec.describe AttoCronmonitor::Schedule do
  before { skip "Fugit not bundled" unless defined?(Fugit) }

  it "fugit: 'every weekday at 9am'" do
    text = "every weekday at 9am"
    f = described_class.cron_fields(text, described_class.parse_cron(text), now: NOW)
    expect(f["schedule_kind"]).to eq("cron")
    expect(f["schedule_label"]).to eq(text)
    expect(f["next_due_at"]).to eq("2026-11-30T09:00:00Z")
    expect(f["interval_seconds"]).to eq(86_400)
    expect(f["schedule"].split.size).to eq(5)
  end

  it "manual: Feb 31" do
    f = described_class.cron_fields("0 5 31 2 *", described_class.parse_cron("0 5 31 2 *"), now: NOW)
    expect(f).to include("schedule_kind" => "manual", "next_due_at" => nil, "interval_seconds" => nil, "schedule" => "0 5 31 2 *")
  end

  it "schedule: zone suffix travels in time_zone; next due is UTC" do
    f = described_class.cron_fields("0 7 * * * Europe/London", described_class.parse_cron("0 7 * * * Europe/London"), now: Time.utc(2027, 6, 1))
    expect(f).to include("schedule" => "0 7 * * *", "time_zone" => "Europe/London", "next_due_at" => "2027-06-01T06:00:00Z")
  end

  it "schedule: interval is the smallest gap among the next five" do
    f = described_class.cron_fields("*/5 * * * *", described_class.parse_cron("*/5 * * * *"), now: NOW)
    expect(f["interval_seconds"]).to eq(300)
    f = described_class.cron_fields("0 7 * * 1-5", described_class.parse_cron("0 7 * * 1-5"), now: Time.utc(2026, 12, 4, 8)) # a Friday
    expect(f["interval_seconds"]).to eq(86_400) # Fri → Mon is 3 days, but Mon → Tue is 1
  end

  it "schedule: TZ is used only when it names an IANA zone" do
    expect(described_class.iana_zone("Europe/London")).to eq("Europe/London")
    expect(described_class.iana_zone("UTC")).to eq("UTC")
    expect(described_class.iana_zone(":/etc/localtime")).to be_nil
    expect(described_class.iana_zone("EST+5")).to be_nil
    expect(described_class.iana_zone("Not/AZone")).to be_nil if defined?(EtOrbi) && EtOrbi.respond_to?(:get_tzone)
  end

  it "schedule: labels over 200 characters are cut, not refused" do
    text = "0 7 * * * " + ("x" * 300)
    expect(described_class.manual(text, nil)["schedule_label"].length).to eq(200)
    expect(described_class.cron_fields(text, nil, now: NOW)["schedule"].length).to eq(200)
  end

  it "schedule: previous occurrence is the slot a poll fires" do
    cron = described_class.parse_cron("*/5 * * * *")
    expect(described_class.previous_occurrence(cron, Time.utc(2026, 12, 1, 7, 5, 12))).to eq(Time.utc(2026, 12, 1, 7, 5))
    expect(described_class.previous_occurrence(cron, Time.utc(2026, 12, 1, 7, 5, 0))).to eq(Time.utc(2026, 12, 1, 7, 5))
  end
end

RSpec.describe AttoCronmonitor::Schedules::SidekiqCron, :sidekiq, :sidekiq_cron do
  let(:config) { AttoCronmonitor::Config.new }

  it "sidekiq_cron: fixture schedule → expected payload" do
    Sidekiq::Cron::Job.create(name: "send_digest", cron: "0 7 * * *", class: "DigestJob")
    Sidekiq::Cron::Job.create(name: "every_five", cron: "*/5 * * * *", class: "PollJob")
    Sidekiq::Cron::Job.create(name: "feb31", cron: "0 5 31 2 *", class: "NeverJob") rescue nil
    Sidekiq::Cron::Job.create(name: "skip me", cron: "0 1 * * *", class: "X")
    Sidekiq::Cron::Job.find("every_five").disable!
    config.job "send_digest", grace: 1800, max_runtime: 7200
    config.ignore "skip me"

    jobs = described_class.jobs(config: config, now: NOW).sort_by { |j| j["key"] }
    digest = jobs.find { |j| j["key"] == "send_digest" }
    expect(digest).to eq(
      "key" => "send_digest", "class" => "DigestJob", "paused" => false,
      "grace_seconds" => 1800, "max_runtime_seconds" => 7200,
      "schedule_kind" => "cron", "schedule" => "0 7 * * *", "time_zone" => digest["time_zone"],
      "schedule_label" => "0 7 * * *", "interval_seconds" => 86_400, "next_due_at" => "2026-12-01T07:00:00Z",
    )
    expect(jobs.find { |j| j["key"] == "every_five" }).to include("paused" => true, "interval_seconds" => 300)
    expect(jobs.map { |j| j["key"] }).not_to include("skip me")
    feb = jobs.find { |j| j["key"] == "feb31" }
    expect(feb["schedule_kind"]).to eq("manual") if feb # 1.12 refuses to save an impossible cron
  end
end

RSpec.describe AttoCronmonitor::Schedules::SidekiqScheduler, :sidekiq, :sidekiq_scheduler do
  let(:config) { AttoCronmonitor::Config.new }

  # As SidekiqScheduler::Manager does in a process whose scheduler is enabled.
  def enabled_scheduler
    sched = SidekiqScheduler::Scheduler.new
    sched.enabled = true
    SidekiqScheduler::Scheduler.instance = sched
  end

  after { SidekiqScheduler::Scheduler.instance = nil }

  it "sidekiq_scheduler: a process whose scheduler is disabled can't read the schedule" do
    Sidekiq.instance_variable_set(:@schedule, nil) # a disabled process never sets it
    SidekiqScheduler::Scheduler.instance = SidekiqScheduler::Scheduler.new.tap { |s| s.enabled = false }
    expect(described_class).not_to be_readable
    expect { described_class.jobs(config: config, now: NOW) }.to raise_error(AttoCronmonitor::Schedules::Unreadable)
    Sidekiq.schedule = {}
    expect(described_class).not_to be_readable # still disabled
  end

  it "sidekiq_scheduler: fixture schedule → expected payload" do
    enabled_scheduler
    Sidekiq.schedule = {
      "nightly" => { "cron" => "0 3 * * *", "class" => "NightlyJob" },
      "zoned" => { "cron" => ["0 7 * * * Europe/London", { "first_in" => "1m" }], "class" => "ZonedJob" },
      "poll" => { "every" => ["15m", { "first_in" => "1m" }], "class" => "PollJob" },
      "tick" => { "interval" => "90s", "class" => "TickJob" },
      "once" => { "at" => "3000/01/01 00:00", "class" => "OnceJob" },
      "later" => { "in" => "1h", "class" => "LaterJob" },
      "PlainNameJob" => { "cron" => "*/10 * * * *" },
      "staging_only" => { "cron" => "0 1 * * *", "class" => "S", "rails_env" => "staging" },
    }
    jobs = described_class.jobs(config: config, now: NOW).map { |j| [j["key"], j] }.to_h
    expect(jobs.keys).to contain_exactly("nightly", "zoned", "poll", "tick", "PlainNameJob")
    expect(jobs["nightly"]).to include("schedule_kind" => "cron", "next_due_at" => "2026-12-01T03:00:00Z", "class" => "NightlyJob")
    expect(jobs["zoned"]).to include("time_zone" => "Europe/London", "schedule" => "0 7 * * *")
    expect(jobs["poll"]).to include("schedule_kind" => "interval", "interval_seconds" => 900, "next_due_at" => nil, "schedule_label" => "every 15m")
    expect(jobs["tick"]).to include("schedule_kind" => "interval", "interval_seconds" => 90)
    expect(jobs["PlainNameJob"]).to include("class" => "PlainNameJob", "interval_seconds" => 600)
  end
end

RSpec.describe AttoCronmonitor::Schedules::SolidQueue, :solid_queue do
  let(:config) { AttoCronmonitor::Config.new }

  it "solid_queue: fixture schedule → expected payload" do
    SolidQueue::RecurringTask.delete_all
    SolidQueue::RecurringTask.create!(key: "nightly_report", schedule: "every day at 3am", class_name: "SqTaggedJob", static: true)
    SolidQueue::RecurringTask.create!(key: "cleanup", schedule: "*/15 * * * *", command: "1 + 1", static: true)
    jobs = described_class.jobs(config: config, now: NOW).map { |j| [j["key"], j] }.to_h
    expect(jobs["nightly_report"]).to include(
      "class" => "SqTaggedJob", "schedule_kind" => "cron", "schedule_label" => "every day at 3am",
      "next_due_at" => "2026-12-01T03:00:00Z", "interval_seconds" => 86_400,
    )
    expect(jobs["cleanup"]).to include("class" => "command", "interval_seconds" => 900)
  end
end
