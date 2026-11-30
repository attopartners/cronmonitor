# frozen_string_literal: true

require "spec_helper"

if defined?(Sidekiq)
  # PlainFailingWorker and PlainOkWorker: spec/support/workers.rb

  # Fails like a job interrupted by a deploy, then succeeds when Sidekiq
  # re-runs it. `wrap` raises an error whose cause is the Shutdown, as when a
  # job rescues and re-raises.
  class PlainShutdownWorker
    include Sidekiq::Worker
    class << self
      attr_accessor :mode
    end

    def perform(*)
      case self.class.mode
      when :shutdown then raise Sidekiq::Shutdown
      when :wrapped
        begin
          raise Sidekiq::Shutdown
        rescue Sidekiq::Shutdown
          raise IOError, "connection closed while shutting down"
        end
      end
    end
  end
end

if defined?(Sidekiq) && defined?(ActiveJob)
  class SkUnhandledAjJob < ActiveJob::Base
    self.queue_adapter = :sidekiq
    def perform(*)
      raise IOError, "aj boom"
    end
  end
end

RSpec.describe AttoCronmonitor::Reporting::SidekiqServerMiddleware, :sidekiq do
  let(:transport) { FakeTransport.new }
  let(:tag) { { "key" => "nightly", "source" => "sidekiq_cron", "occurrence" => "2026-12-01T03:00:00Z" } }

  before do
    stub_const("ENV", ENV.to_h.merge("CRONMONITOR_SECRET" => "s", "ATTO_NAMESPACE" => "example-app"))
    as_production
    AttoCronmonitor::Tagging.install!
    AttoCronmonitor::Reporting.install!
    AttoCronmonitor.transport_override = transport
  end

  # The chain and death handlers as installed: what Sidekiq's processor and
  # its retry code use.
  def config
    Sidekiq.respond_to?(:default_configuration) ? Sidekiq.default_configuration : Sidekiq
  end

  def process(worker_class, msg)
    worker = worker_class.new
    worker.jid = msg["jid"]
    config.server_middleware.invoke(worker, msg, "default") { worker.perform(*msg["args"]) }
  end

  # What Sidekiq does when a job dies: the stored payload, with retry_count
  # already set for the execution that just failed, and the exception.
  def die(msg, error)
    config.death_handlers.each { |h| h.call(msg, error) }
  end

  def msg_for(klass, **extra)
    { "class" => klass.name, "jid" => "jid-abc", "args" => [], "queue" => "default", "cronmonitor" => tag }.merge(extra.transform_keys(&:to_s))
  end

  it "sidekiq: a plain worker reports start and success" do
    process(PlainOkWorker, msg_for(PlainOkWorker, retry: true))
    expect(transport.events).to eq(%w[start success])
    expect(transport.pings.first).to include("check" => "attopartners/example-app/sidekiq_cron/nightly",
                                             "occurrence" => "2026-12-01T03:00:00Z", "jid" => "jid-abc")
  end

  it "sidekiq: an untagged plain worker is not reported" do
    msg = msg_for(PlainOkWorker)
    msg.delete("cronmonitor")
    process(PlainOkWorker, msg)
    expect(transport.pings).to be_empty
  end

  it "sidekiq: retries left → non-final, then dead → promoted" do
    first = msg_for(PlainFailingWorker, retry: true)
    expect { process(PlainFailingWorker, first) }.to raise_error(IOError, "worker boom")
    start, failure = transport.pings
    expect(failure).to include("event" => "failure", "final" => false, "error" => "IOError: worker boom")

    # A retry is a new attempt (codex1#6).
    retried = first.merge("retry_count" => 0)
    expect { process(PlainFailingWorker, retried) }.to raise_error(IOError)
    expect(transport.pings[2]["attempt_id"]).not_to eq(start["attempt_id"])

    # It dies (killed from the retry set): the death handler promotes the
    # attempt that failed last, not a new one.
    dead = first.merge("retry_count" => 1, "error_class" => "IOError", "error_message" => "worker boom")
    die(dead, IOError.new("worker boom"))
    promotion = transport.pings.last
    expect(promotion).to include("event" => "failure", "final" => true, "attempt_id" => transport.pings[2]["attempt_id"])
  end

  it "codex1#6: Sidekiq retry is a new attempt" do
    first = msg_for(PlainFailingWorker, retry: true)
    expect { process(PlainFailingWorker, first) }.to raise_error(IOError)
    expect { process(PlainFailingWorker, first.merge("retry_count" => 0)) }.to raise_error(IOError)
    expect { process(PlainFailingWorker, first.merge("retry_count" => 1)) }.to raise_error(IOError)
    starts = transport.pings.select { |p| p["event"] == "start" }
    expect(starts.size).to eq(3)
    expect(starts.map { |p| p["attempt_id"] }.uniq.size).to eq(3)
    # Same jid and occurrence throughout: one scheduled run, three executions.
    expect(starts.map { |p| p["jid"] }.uniq).to eq([first["jid"]])
    expect(starts.map { |p| p["occurrence"] }.uniq.size).to eq(1)
  end

  it "codex2#2: death-handler promotion, delivered twice" do
    first = msg_for(PlainFailingWorker, retry: true)
    expect { process(PlainFailingWorker, first) }.to raise_error(IOError)
    failed = transport.pings.last
    expect(failed).to include("event" => "failure", "final" => false)
    # Sidekiq can run death handlers again for the same job (another process,
    # a retry of the kill). Both deliveries promote the same attempt; the
    # worker applies the first and ignores the second (worker codex2#2).
    dead = first.merge("error_class" => "IOError", "error_message" => "worker boom")
    2.times { die(dead, IOError.new("worker boom")) }
    promotions = transport.pings.last(2)
    expect(promotions).to all(include("event" => "failure", "final" => true, "attempt_id" => failed["attempt_id"]))
  end

  it "sidekiq: a shutdown is not an outcome; the re-run resolves the occurrence" do
    require "sidekiq/fetch" unless defined?(Sidekiq::Shutdown)
    skip "Sidekiq::Shutdown not defined" unless defined?(Sidekiq::Shutdown)
    %i[shutdown wrapped].each do |mode|
      transport.deliveries.clear
      # retry: false would make any failure final: a shutdown must still report nothing.
      msg = msg_for(PlainShutdownWorker, retry: false)
      PlainShutdownWorker.mode = mode
      expect { process(PlainShutdownWorker, msg) }.to raise_error(Exception)
      expect(transport.events).to eq(%w[start])
      # Sidekiq requeues it unchanged: same jid, same retry_count, same attempt.
      PlainShutdownWorker.mode = nil
      process(PlainShutdownWorker, msg)
      expect(transport.events).to eq(%w[start start success])
      expect(transport.pings.map { |p| p["attempt_id"] }.uniq.size).to eq(1)
    end
  end

  it "sidekiq: a shutdown inside an ActiveJob job reports nothing either", :active_job do
    require "sidekiq/fetch" unless defined?(Sidekiq::Shutdown)
    skip "Sidekiq::Shutdown not defined" unless defined?(Sidekiq::Shutdown)
    klass = Class.new(ActiveJob::Base) do
      def self.name
        "SkShutdownAjJob"
      end
      self.queue_adapter = :sidekiq
      def perform(*)
        raise Sidekiq::Shutdown
      end
    end
    stub_const("SkShutdownAjJob", klass)
    AttoCronmonitor::Tagging.with(tag, "SkShutdownAjJob") { klass.perform_later }
    item = Sidekiq::Queue.new("default").first.item
    wrapper = Object.const_get(item["class"]).new
    wrapper.jid = item["jid"]
    expect { config.server_middleware.invoke(wrapper, item.merge("retry" => false), "default") { wrapper.perform(*item["args"]) } }
      .to raise_error(Sidekiq::Shutdown)
    expect(transport.events).to eq(%w[start])
  end

  it "sidekiq: retry false → final" do
    expect { process(PlainFailingWorker, msg_for(PlainFailingWorker, retry: false)) }.to raise_error(IOError)
    expect(transport.pings.last).to include("event" => "failure", "final" => true)
  end

  it "sidekiq: the death handler promotes ActiveJob-wrapped jobs too", :active_job do
    msg = msg_for(SkUnhandledAjJob, wrapped: "SkUnhandledAjJob")
    msg.delete("cronmonitor")
    msg["args"] = [SkUnhandledAjJob.new.serialize.merge("cronmonitor" => tag)]
    die(msg.merge("retry_count" => 0), IOError.new("aj boom"))
    expect(transport.pings.last).to include("event" => "failure", "final" => true,
                                            "check" => "attopartners/example-app/sidekiq_cron/nightly")
  end

  it "§9.3: an ActiveJob job through the installed Sidekiq chain gets Sidekiq's finality", :active_job do
    # Enqueue through the real adapter, then process the payload the way
    # Sidekiq's processor does: the wrapper class inside the server chain.
    AttoCronmonitor::Tagging.with(tag, "SkUnhandledAjJob") { SkUnhandledAjJob.perform_later }
    item = Sidekiq::Queue.new("default").first.item
    wrapper = Object.const_get(item["class"])
    run = lambda do |msg|
      worker = wrapper.new
      worker.jid = msg["jid"]
      config.server_middleware.invoke(worker, msg, "default") { worker.perform(*msg["args"]) }
    end

    expect { run.call(item.merge("retry" => true)) }.to raise_error(IOError, "aj boom")
    expect(transport.pings.last).to include("event" => "failure", "final" => false)
    expect { run.call(item.merge("retry" => 3, "retry_count" => 2)) }.to raise_error(IOError)
    expect(transport.pings.last).to include("event" => "failure", "final" => true)
  end
end
