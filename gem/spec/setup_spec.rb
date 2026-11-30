# frozen_string_literal: true

require "spec_helper"

RSpec.describe AttoCronmonitor::Setup do
  let(:transport) { FakeTransport.new }

  before do
    stub_const("ENV", ENV.to_h.merge("CRONMONITOR_SECRET" => "s", "ATTO_NAMESPACE" => "example-app"))
    as_production
    AttoCronmonitor.transport_override = transport
  end

  it "railtie: no scheduler loaded → no hooks" do
    installed = described_class.install!
    loaded = {
      sidekiq_cron: defined?(Sidekiq::Cron::Job),
      sidekiq_scheduler: defined?(SidekiqScheduler::Scheduler),
      solid_queue_scheduler_start: defined?(SolidQueue::RecurringTask),
      active_job: defined?(ActiveJob::Base),
    }
    loaded.each do |hook, present|
      expect(installed.include?(hook)).to eq(present ? true : false), "#{hook}: installed #{installed.inspect}"
    end
    expect(installed).to be_empty unless loaded.values.any? || defined?(Sidekiq)
  end

  it "railtie: nothing at all when the gem is off" do
    stub_const("ENV", ENV.to_h.merge("CRONMONITOR_SECRET" => ""))
    AttoCronmonitor.instance_variable_set(:@identity, nil)
    expect(described_class.install!).to eq([])
  end

  describe "Sidekiq", :sidekiq, :sidekiq_cron do
    it "syncer: only the scheduler process syncs" do
      Sidekiq::Cron::Job.create(name: "nightly", cron: "0 3 * * *", class: "PlainCronWorker")
      events = Sidekiq.respond_to?(:default_configuration) ? Sidekiq.default_configuration[:lifecycle_events] : Sidekiq.options[:lifecycle_events]
      events[:startup].clear
      allow(AttoCronmonitor::Syncer).to receive(:start).and_wrap_original do |orig, sources, **|
        orig.call(sources, delay: 0, interval: 3600)
      end

      # A web or console process: configure_server's block doesn't run, so no
      # startup hook, and nothing is sent.
      allow(Sidekiq).to receive(:server?).and_return(false)
      described_class.install!
      expect(events[:startup]).to be_empty
      sleep 0.05
      expect(transport.deliveries).to be_empty

      # A Sidekiq server process: its :startup event is what syncs.
      allow(Sidekiq).to receive(:server?).and_return(true)
      AttoCronmonitor::Syncer.register!
      expect(events[:startup].size).to eq(1)
      events[:startup].each(&:call)
      deadline = Time.now + 5
      sleep 0.02 while transport.deliveries.empty? && Time.now < deadline
      path, body = transport.deliveries.first
      expect(path).to eq("/api/v1/sync")
      expect(body).to include("cluster" => "attopartners", "namespace" => "example-app", "source" => "sidekiq_cron", "boot" => true)
      expect(body["jobs"].map { |j| j["key"] }).to eq(["nightly"])
    ensure
      AttoCronmonitor::Syncer.stop
      events&.fetch(:startup)&.clear
    end
  end

  describe "sidekiq-scheduler", :sidekiq, :sidekiq_scheduler do
    after { SidekiqScheduler::Scheduler.instance = nil }

    it "syncer: only the scheduler process syncs (sidekiq-scheduler: only where it's enabled)" do
      # A Sidekiq process whose scheduler is disabled: Manager leaves
      # Sidekiq.schedule unset. It must send no sync at all, not jobs: [].
      SidekiqScheduler::Scheduler.instance = SidekiqScheduler::Scheduler.new.tap { |s| s.enabled = false }
      Sidekiq.instance_variable_set(:@schedule, nil) # a disabled process never sets it
      expect(AttoCronmonitor::Syncer.sync_now([AttoCronmonitor::Schedules::SidekiqScheduler], boot: true)).to eq([])
      expect(transport.deliveries).to be_empty

      # The process that runs it syncs its schedule.
      SidekiqScheduler::Scheduler.instance = SidekiqScheduler::Scheduler.new.tap { |s| s.enabled = true }
      Sidekiq.schedule = { "nightly" => { "cron" => "0 3 * * *", "class" => "PlainCronWorker" } }
      AttoCronmonitor::Syncer.sync_now([AttoCronmonitor::Schedules::SidekiqScheduler], boot: true)
      expect(transport.deliveries.map { |_, b| [b["source"], b["jobs"].map { |j| j["key"] }] }).to eq([["sidekiq_scheduler", ["nightly"]]])
    end
  end

  describe "Solid Queue", :solid_queue do
    it "syncer: only the scheduler process syncs (Solid Queue)" do
      SolidQueueApp.reset!
      SolidQueue::RecurringTask.create!(key: "nightly_report", schedule: "0 3 * * *", class_name: "SqTaggedJob", static: true)
      hooks = []
      allow(SolidQueue).to receive(:on_scheduler_start) { |&blk| hooks << blk }
      expect(described_class.install!).to include(:solid_queue_scheduler_start)
      expect(transport.deliveries).to be_empty

      allow(AttoCronmonitor::Syncer).to receive(:start).and_wrap_original { |orig, s, **| orig.call(s, delay: 0, interval: 3600) }
      hooks.each(&:call) # the scheduler process starting
      deadline = Time.now + 5
      sleep 0.02 while transport.deliveries.empty? && Time.now < deadline
      expect(transport.deliveries.first.last).to include("source" => "solid_queue", "boot" => true)
    ensure
      AttoCronmonitor::Syncer.stop
    end
  end

  describe "unsupported scheduler versions" do
    def loaded_as(gem_name, version)
      specs = Gem.loaded_specs.merge(gem_name => Struct.new(:version).new(Gem::Version.new(version)))
      allow(Gem).to receive(:loaded_specs).and_return(specs)
    end

    it "syncer: a supported version sends no unsupported field", :sidekiq, :sidekiq_cron do
      body = AttoCronmonitor::Syncer.payload_for(AttoCronmonitor::Schedules::SidekiqCron, boot: true)
      expect(body).not_to have_key("unsupported")
    end

    it "syncer: sidekiq-cron outside its range installs no hook but syncs, saying so", :sidekiq, :sidekiq_cron do
      loaded_as("sidekiq-cron", "1.13.0")
      Sidekiq::Cron::Job.create(name: "send_digest", cron: "0 7 * * *", class: "DigestJob")
      expect(AttoCronmonitor::Tagging.install!).not_to include(:sidekiq_cron)
      body = AttoCronmonitor::Syncer.sync_now([AttoCronmonitor::Schedules::SidekiqCron], boot: true).first
      expect(body["unsupported"]).to eq("sidekiq-cron 1.13.0")
      expect(body["jobs"].map { |j| j["key"] }).to include("send_digest")
      expect(transport.deliveries.map(&:last)).to eq([body])
    end

    it "syncer: sidekiq-scheduler outside its range says so", :sidekiq, :sidekiq_scheduler do
      loaded_as("sidekiq-scheduler", "3.2.1")
      sched = SidekiqScheduler::Scheduler.new
      sched.enabled = true
      SidekiqScheduler::Scheduler.instance = sched
      Sidekiq.schedule = { "nightly" => { "cron" => "0 3 * * *", "class" => "NightlyJob" } }
      body = AttoCronmonitor::Syncer.payload_for(AttoCronmonitor::Schedules::SidekiqScheduler, boot: false)
      expect(body["unsupported"]).to eq("sidekiq-scheduler 3.2.1")
    ensure
      SidekiqScheduler::Scheduler.instance = nil if defined?(SidekiqScheduler)
    end

    it "syncer: Solid Queue reports an unsupported ActiveJob too", :solid_queue do
      SolidQueueApp.reset!
      loaded_as("activejob", "8.2.0")
      body = AttoCronmonitor::Syncer.payload_for(AttoCronmonitor::Schedules::SolidQueue, boot: true)
      expect(body["unsupported"]).to eq("activejob 8.2.0")
    end
  end

  it "syncer: a source whose schedule can't be read sends nothing" do
    broken = Module.new do
      def self.jobs(**)
        raise "redis down"
      end
    end
    stub_const("BrokenSource", broken)
    BrokenSource.const_set(:SOURCE, "sidekiq_cron")
    expect(AttoCronmonitor::Syncer.sync_now([BrokenSource], boot: true)).to eq([])
    expect(transport.deliveries).to be_empty
  end
end
