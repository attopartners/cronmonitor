# frozen_string_literal: true

require "spec_helper"

if defined?(ActiveJob)
  require "globalid"
  GlobalID.app ||= "cronmonitor-spec"

  class RepBase < ActiveJob::Base
    self.queue_adapter = RecordingAdapter.new
  end

  class RepOkJob < RepBase
    def perform(*); end
  end

  class RepRetryThenOkJob < RepBase
    retry_on RuntimeError, wait: 0, attempts: 3
    def perform(*)
      raise "flaky" if executions < 2
    end
  end

  class RepRetryExhaustedJob < RepBase
    retry_on RuntimeError, wait: 0, attempts: 2
    def perform(*)
      raise "always"
    end
  end

  class RepRetryExhaustedBlockJob < RepBase
    retry_on(RuntimeError, wait: 0, attempts: 2) { |_job, _error| nil }
    def perform(*)
      raise "always"
    end
  end

  class RepDiscardJob < RepBase
    discard_on ArgumentError
    def perform(*)
      raise ArgumentError, "bad input"
    end
  end

  class RepDeserializeJob < RepBase
    discard_on ActiveJob::DeserializationError
    def perform(*); end
  end

  class RepAbortedRetryJob < RepBase
    self.queue_adapter = RecordingAdapter.new # its own, so "nothing enqueued" is about this job
    retry_on RuntimeError, wait: 0, attempts: 3
    # Rails 5.2 – 6.0 return self from #enqueue even when this aborts.
    before_enqueue { |job| throw :abort if job.executions.to_i >= 1 }
    def perform(*)
      raise "boom"
    end
  end

  class RepFailingAdapterJob < ActiveJob::Base
    self.queue_adapter = FailingAdapter.new
    retry_on RuntimeError, wait: 0, attempts: 3
    def perform(*)
      raise "boom"
    end
  end

  class RepUnhandledJob < RepBase
    def perform(*)
      raise IOError, "unhandled"
    end
  end
end

RSpec.describe AttoCronmonitor::Reporting, :active_job do
  let(:transport) { FakeTransport.new }
  let(:tag) do
    { "key" => "send_digest", "source" => "sidekiq_cron",
      "occurrence" => "2026-12-01T07:00:00Z", "next_due_at" => "2026-12-02T07:00:00Z" }
  end

  before do
    AttoCronmonitor::Tagging.install!
    described_class.install!
    AttoCronmonitor.transport_override = transport
    stub_const("ENV", ENV.to_h.merge("CRONMONITOR_SECRET" => "s", "ATTO_NAMESPACE" => "example-app"))
    as_production
  end

  # Run a job the way a queue adapter does: serialized data (with the tag)
  # through ActiveJob::Base.execute, which deserializes and calls perform_now.
  def execute(klass, *args, tag: self.tag, data: nil, sidekiq_msg: nil)
    data ||= klass.new(*args).serialize
    data["cronmonitor"] = tag if tag
    data["provider_job_id"] ||= "jid-1"
    run = -> { ActiveJob::Base.execute(data) }
    if sidekiq_msg
      AttoCronmonitor::Reporting::SidekiqServerMiddleware.new.call(nil, sidekiq_msg, "default") { run.call }
    else
      run.call
    end
  end

  def outcome
    transport.pings.reject { |p| p["event"] == "start" }
  end

  # Serialized data for a retry_on job on its last allowed attempt (2 of 2).
  # Rails 5.2 counts `executions`; 6.0+ counts per exception list.
  def used_up(klass)
    klass.new.serialize.merge("executions" => 1, "exception_executions" => { "[RuntimeError]" => 1 })
  end

  it "reporting: start then success, with the check key, occurrence and next due" do
    execute(RepOkJob, 1)
    start, success = transport.pings
    expect(start).to include("check" => "attopartners/example-app/sidekiq_cron/send_digest", "event" => "start",
                             "occurrence" => "2026-12-01T07:00:00Z", "next_due_at" => "2026-12-02T07:00:00Z", "jid" => "jid-1")
    expect(success).to include("event" => "success", "attempt_id" => start["attempt_id"])
    expect(start["attempt_id"]).to match(/\A[0-9a-f-]{36}\z/)
  end

  it "tag: ad-hoc perform_later of a scheduled class (not reported)" do
    execute(RepOkJob, tag: nil)
    expect(transport.pings).to be_empty
  end

  it "codex1#5: handled ActiveJob failures reported" do
    execute(RepRetryThenOkJob) # retry_on handles it and retries
    execute(RepDiscardJob)     # discard_on handles it
    events = outcome.map { |p| [p["event"], p["final"]] }
    expect(events).to eq([["failure", false], ["failure", true]])
    expect(transport.events).not_to include("success")
  end

  it "§9.3: retry_on with a retry that then succeeds (no alert)" do
    execute(RepRetryThenOkJob)
    retried = RepRetryThenOkJob.queue_adapter.enqueued.last
    expect(retried).not_to be_nil
    execute(RepRetryThenOkJob, data: retried.serialize.merge("provider_job_id" => retried.provider_job_id))
    expect(outcome.map { |p| [p["event"], p["final"]] }).to eq([["failure", false], ["success", nil]])
    expect(transport.pings.map { |p| p["attempt_id"] }.uniq.size).to eq(2) # each execution is its own attempt
  end

  it "§9.3: retry_on with attempts used up, without a block (exception leaves perform_now)" do
    data = used_up(RepRetryExhaustedJob)
    expect { execute(RepRetryExhaustedJob, data: data) }.to raise_error(RuntimeError, "always")
    expect(outcome.last).to include("event" => "failure", "final" => true)
  end

  it "§9.3: retry_on with attempts used up, with a block" do
    data = used_up(RepRetryExhaustedBlockJob)
    execute(RepRetryExhaustedBlockJob, data: data)
    expect(outcome.last).to include("event" => "failure", "final" => true)
  end

  it "§9.3: discard_on" do
    execute(RepDiscardJob)
    expect(outcome).to eq([outcome.first])
    expect(outcome.first).to include("event" => "failure", "final" => true)
    expect(outcome.first["error"]).to eq("ArgumentError: bad input")
  end

  it "codex2#5: handled DeserializationError reported" do
    data = RepDeserializeJob.new.serialize
    data["arguments"] = [{ "_aj_globalid" => "gid://cronmonitor-spec/NoSuchModel/1" }]
    execute(RepDeserializeJob, data: data)
    expect(transport.events).to eq(%w[start failure])
    expect(outcome.first).to include("final" => true)
    expect(outcome.first["error"]).to start_with("ActiveJob::DeserializationError")
  end

  it "codex2#3: aborted / failed retry enqueue is final" do
    execute(RepAbortedRetryJob) # first execution: before_enqueue aborts the retry
    aborted = outcome.last
    expect(aborted).to include("event" => "failure", "final" => true)
    expect(aborted["error"]).to include("retry enqueue failed")

    expect { execute(RepFailingAdapterJob) }.to raise_error(IOError)
    failed = outcome.last
    expect(failed).to include("event" => "failure", "final" => true)
    expect(failed["error"]).to include("retry enqueue failed: IOError: Redis is down")
  end

  it "selfcheck#e: Rails 5.2 aborted retry detected" do
    # On Rails 5.2 – 6.0 #enqueue returns self when aborted: the gem compares
    # provider_job_id instead. Every leg runs this; the 5.2 legs exercise that branch.
    execute(RepAbortedRetryJob)
    expect(RepAbortedRetryJob.queue_adapter.enqueued).to be_empty
    expect(outcome.last).to include("final" => true)
    expect(outcome.last["error"]).to include("retry enqueue failed: not enqueued")
  end

  it "§9.3: other adapters (Solid Queue, unknown): an exception leaving perform_now is final" do
    expect { execute(RepUnhandledJob) }.to raise_error(IOError, "unhandled")
    expect(outcome.last).to include("event" => "failure", "final" => true, "error" => "IOError: unhandled")
  end

  describe "on Sidekiq", :sidekiq do
    it "§9.3: on the Sidekiq adapter without its payload, an exception leaving perform_now is not final" do
      klass = Class.new(RepUnhandledJob) do
        def self.name
          "RepSidekiqUnhandledJob"
        end
        self.queue_adapter = :sidekiq
      end
      stub_const("RepSidekiqUnhandledJob", klass)
      expect { execute(klass) }.to raise_error(IOError)
      expect(outcome.last).to include("final" => false)
    end

    it "§9.3: unhandled exception on Sidekiq with retries left is not final" do
      msg = { "jid" => "jid-1", "retry" => true }
      expect { execute(RepUnhandledJob, sidekiq_msg: msg) }.to raise_error(IOError)
      expect(outcome.last).to include("final" => false)
      msg = { "jid" => "jid-1", "retry" => 5, "retry_count" => 2 }
      expect { execute(RepUnhandledJob, sidekiq_msg: msg) }.to raise_error(IOError)
      expect(outcome.last).to include("final" => false)
    end

    it "§9.3: retry: false" do
      expect { execute(RepUnhandledJob, sidekiq_msg: { "jid" => "j", "retry" => false }) }.to raise_error(IOError)
      expect(outcome.last).to include("final" => true)
    end

    it "§9.3: Sidekiq retries used up" do
      msg = { "jid" => "j", "retry" => 3, "retry_count" => 2 } # this is the 3rd retry: no more
      expect { execute(RepUnhandledJob, sidekiq_msg: msg) }.to raise_error(IOError)
      expect(outcome.last).to include("final" => true)
      msg = { "jid" => "j", "retry" => true, "retry_count" => 24 }
      expect { execute(RepUnhandledJob, sidekiq_msg: msg) }.to raise_error(IOError)
      expect(outcome.last).to include("final" => true)
    end
  end

  describe "Solid Queue", :solid_queue do
    it "§9.3: Solid Queue failure" do
      SolidQueueApp.reset!
      AttoCronmonitor::Tagging::SolidQueueLookup.reset!
      SolidQueue::RecurringTask.create!(key: "sq_unhandled", schedule: "0 3 * * *", class_name: "SqUnhandledJob", static: true)
      SolidQueue::RecurringTask.find_by(key: "sq_unhandled").enqueue(at: Time.utc(2026, 12, 1, 3))
      job = SolidQueue::Job.last
      expect { ActiveJob::Base.execute(job.arguments.merge("provider_job_id" => job.id)) }.to raise_error(IOError)
      start, failure = transport.pings
      expect(start).to include("check" => "attopartners/example-app/solid_queue/sq_unhandled",
                               "occurrence" => "2026-12-01T03:00:00Z", "next_due_at" => "2026-12-02T03:00:00Z")
      expect(failure).to include("event" => "failure", "final" => true)
    end
  end

  describe "safety" do
    it "reporting: the job's exception is re-raised unchanged" do
      error = nil
      begin
        execute(RepUnhandledJob)
      rescue IOError => e
        error = e
      end
      expect(error.message).to eq("unhandled")
      expect(error.backtrace.first).to include("reporting_spec.rb")
    end

    it "reporting: a failing transport never breaks the job" do
      broken = Object.new
      def broken.deliver(*)
        raise "transport exploded"
      end
      AttoCronmonitor.transport_override = broken
      expect { execute(RepOkJob) }.not_to raise_error
      expect { execute(RepDiscardJob) }.not_to raise_error
    end

    it "reporting: errors are truncated to 4 KB" do
      long = Class.new(RepBase) do
        def self.name
          "RepLongErrorJob"
        end
        discard_on RuntimeError
        def perform(*)
          raise "x" * 10_000
        end
      end
      stub_const("RepLongErrorJob", long)
      execute(long)
      expect(outcome.last["error"].length).to be <= 4096
    end
  end
end
