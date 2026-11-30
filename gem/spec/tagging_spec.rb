# frozen_string_literal: true

require "spec_helper"

# Jobs used by the tagging and reporting specs.
if defined?(Sidekiq)
  worker_mod = Sidekiq::Worker # Sidekiq 5.2 has no Sidekiq::Job mixin; 7 keeps this alias
  class PlainCronWorker
    def perform(*); end
  end
  PlainCronWorker.include(worker_mod)
end

if defined?(ActiveJob)
  class TaggedAjJob < ActiveJob::Base
    def perform(*); end
  end

  class RetryingAjJob < ActiveJob::Base
    retry_on RuntimeError, wait: 0, attempts: 3
    def perform(*)
      raise "boom"
    end
  end
end

module TagHelpers
  def queued(queue = "default")
    Sidekiq::Queue.new(queue).map(&:item)
  end

  def tag_of(item)
    item["cronmonitor"]
  end

  def aj_tag_of(item)
    item["args"].first["cronmonitor"]
  end

  # Sidekiq's own path for a retry: the job sits in the retry set, and the
  # scheduled-set poller re-pushes the stored payload through Sidekiq::Client.
  def retry_through_sidekiq(item)
    Sidekiq.redis { |r| r.zadd("retry", (Time.now.to_f - 10).to_s, Sidekiq.dump_json(item.merge("retry_count" => 0))) }
    Sidekiq.redis { |r| r.del("queue:#{item["queue"]}") }
    enq = Sidekiq::Scheduled::Enq
    poller = enq.instance_method(:initialize).arity.zero? ? enq.new : enq.new(Sidekiq.respond_to?(:default_configuration) ? Sidekiq.default_configuration : nil)
    poller.enqueue_jobs
    queued(item["queue"]).first
  end
end

RSpec.describe AttoCronmonitor::Tagging do
  include TagHelpers

  it "tag: keys the sync would drop are never tagged" do
    t = Time.utc(2026, 12, 1, 7)
    expect(described_class.tag("sidekiq_cron", "ok", t)).not_to be_nil
    expect(described_class.tag("sidekiq_cron", "a|b", t)).to be_nil
    expect(described_class.tag("sidekiq_cron", "x" * 201, t)).to be_nil
    expect(described_class.tag("sidekiq_cron", "", t)).to be_nil
    AttoCronmonitor.configure { |c| c.ignore "clear_solid_queue_finished_jobs" }
    expect(described_class.tag("solid_queue", "clear_solid_queue_finished_jobs", t)).to be_nil
  end

  before { described_class.install! }

  describe "sidekiq-cron", :sidekiq, :sidekiq_cron do
    def cron_job(klass, cron: "* * * * *", name: "every_minute")
      attrs = { name: name, cron: cron, class: klass.to_s, queue: "default" }
      # sidekiq-cron 1.x checks `defined?(ActiveJob::Base)` inside Sidekiq::Cron,
      # which Sidekiq 7's Sidekiq::ActiveJob shadows: such apps must flag
      # ActiveJob classes explicitly, and then sidekiq-cron builds the payload itself.
      attrs[:active_job] = true if klass < ActiveJob::Base && defined?(Sidekiq::ActiveJob) rescue nil
      Sidekiq::Cron::Job.create(**attrs)
      Sidekiq::Cron::Job.find(name)
    end

    # A poll a few seconds after the next slot of `every` seconds: sidekiq-cron
    # won't enqueue a slot from before the job was saved, or one over 60 s old.
    def next_poll(every = 60, late = 12)
      now = Time.now.utc.to_i
      Time.at(now - (now % every) + every + late).utc
    end

    it "codex2#1: sidekiq-cron real poller path tags the job" do
      job = cron_job(PlainCronWorker)
      poll = next_poll
      job.test_and_enque_for_time!(poll)
      item = queued.first
      expect(item).not_to be_nil
      expect(tag_of(item)).to eq("key" => "every_minute", "source" => "sidekiq_cron",
                                 "occurrence" => (poll - 12).iso8601, "next_due_at" => (poll + 48).iso8601)
    end

    it "codex2#1: sidekiq-cron real poller path tags an ActiveJob job" do
      job = cron_job(TaggedAjJob)
      job.test_and_enque_for_time!(next_poll)
      item = queued.first
      expect(aj_tag_of(item)).to include("key" => "every_minute", "source" => "sidekiq_cron")
      # And it deserializes onto the job instance.
      aj = ActiveJob::Base.deserialize(item["args"].first)
      expect(aj.cronmonitor_tag).to eq(aj_tag_of(item))
    end

    it "selfcheck#d: sidekiq-cron occurrence from the poller time" do
      job = cron_job(PlainCronWorker, cron: "*/5 * * * *", name: "five")
      # The poller fires a little after the slot; enque! itself only sees "now".
      poll = next_poll(300, 12)
      job.test_and_enque_for_time!(poll)
      expect(tag_of(queued.first)["occurrence"]).to eq((poll - 12).iso8601)
    end

    it "tag: an ignored job is never tagged, so never pings" do
      AttoCronmonitor.configure { |c| c.ignore "every_minute" }
      cron_job(PlainCronWorker).test_and_enque_for_time!(next_poll)
      item = queued.first
      expect(item).not_to be_nil
      expect(tag_of(item)).to be_nil
    end

    it "tag: web UI enqueue untagged" do
      job = cron_job(PlainCronWorker)
      job.enque! # what the web UI's "enqueue now" calls
      item = queued.first
      expect(item).not_to be_nil
      expect(tag_of(item)).to be_nil
    end

    it "tag: tag survives Sidekiq retry" do
      cron_job(PlainCronWorker).test_and_enque_for_time!(next_poll)
      item = queued.first
      retried = retry_through_sidekiq(item)
      expect(tag_of(retried)).to eq(tag_of(item))
    end
  end

  describe "sidekiq-scheduler", :sidekiq, :sidekiq_scheduler do
    # The real path: load_schedule! builds the Rufus jobs, and firing one runs
    # the scheduler's own block, which calls idempotent_job_enqueue with the
    # sanitized config (no "cron" in it).
    def fire(name, schedule)
      Sidekiq.schedule = schedule
      sched = SidekiqScheduler::Scheduler.new
      sched.enabled = true
      sched.load_schedule!
      job = sched.scheduled_jobs.fetch(name)
      job.call(false)
    ensure
      sched&.rufus_scheduler&.shutdown(:kill) rescue nil
    end

    it "codex2#1: sidekiq-scheduler real enqueue path tags the job" do
      fire("nightly", "nightly" => { "cron" => "* * * * *", "class" => "PlainCronWorker", "queue" => "default" })
      tag = tag_of(queued.first)
      expect(tag).to include("key" => "nightly", "source" => "sidekiq_scheduler")
      occurrence = Time.iso8601(tag["occurrence"])
      expect(occurrence.sec).to eq(0)
      expect((occurrence - Time.now.utc).abs).to be <= 60
      expect(Time.iso8601(tag["next_due_at"]) - occurrence).to eq(60)
    end

    it "codex2#1: sidekiq-scheduler every-kind tags an ActiveJob job with the trigger time" do
      fire("poll", "poll" => { "every" => "15m", "class" => "TaggedAjJob", "queue" => "default" })
      tag = aj_tag_of(queued.first)
      expect(tag).to include("key" => "poll", "source" => "sidekiq_scheduler")
      expect(tag).not_to have_key("next_due_at")
      expect((Time.iso8601(tag["occurrence"]) - Time.now.utc).abs).to be <= 5
    end
  end

  describe "ActiveJob", :active_job do
    it "tag: a job enqueued from inside a scheduled job's enqueue doesn't inherit its tag", :sidekiq do
      tag = { "key" => "k", "occurrence" => "2026-12-01T07:00:00Z", "source" => "sidekiq_cron" }
      described_class.with(tag, "TaggedAjJob") do
        PlainCronWorker.perform_async # e.g. from an enqueue callback
        TaggedAjJob.perform_later
      end
      plain, aj = queued.partition { |i| i["class"] == "PlainCronWorker" }.map(&:first)
      expect(tag_of(plain)).to be_nil
      expect(aj_tag_of(aj)).to eq(tag)
    end

    it "tag: ad-hoc perform_later untagged", :sidekiq do
      TaggedAjJob.perform_later(1)
      item = queued.first
      expect(aj_tag_of(item)).to be_nil
      expect(tag_of(item)).to be_nil
    end

    it "tag: tag survives retry_on", :sidekiq do
      tag = { "key" => "k", "occurrence" => "2026-12-01T07:00:00Z", "source" => "sidekiq_cron" }
      described_class.with(tag) { RetryingAjJob.perform_later }
      first = queued.first
      Sidekiq.redis { |r| r.del("queue:default") }
      # Run it: it raises, retry_on re-enqueues a new payload through serialize.
      ActiveJob::Base.execute(first["args"].first)
      # Depending on the Rails version, a wait: 0 retry is queued or scheduled.
      again = queued.first || Sidekiq::ScheduledSet.new.map(&:item).first
      expect(again).not_to be_nil
      expect(again["args"].first["executions"]).to eq(1)
      expect(aj_tag_of(again)).to eq(tag)
    end
  end

  describe "Solid Queue", :solid_queue do
    before do
      SolidQueueApp.reset!
      AttoCronmonitor::Tagging::SolidQueueLookup.reset!
    end

    it "codex2#1: Solid Queue RecurringTask#enqueue tags the job on execution" do
      task = SolidQueue::RecurringTask.create!(key: "sq_nightly", schedule: "0 3 * * *", class_name: "SqTaggedJob", static: true)
      run_at = Time.utc(2026, 12, 1, 3)
      task.enqueue(at: run_at)
      job = SolidQueue::Job.last
      aj = ActiveJob::Base.deserialize(job.arguments.merge("provider_job_id" => job.id))
      expect(aj.cronmonitor_tag).to eq("key" => "sq_nightly", "source" => "solid_queue",
                                       "occurrence" => "2026-12-01T03:00:00Z", "next_due_at" => "2026-12-02T03:00:00Z")
    end

    it "codex2#1: a Solid Queue command task (SolidQueue::RecurringJob) is tagged" do
      SolidQueue::RecurringTask.create!(key: "clear_solid_queue_finished_jobs", schedule: "0 3 * * *",
                                        command: "1 + 1", static: true)
      SolidQueue::RecurringTask.find_by(key: "clear_solid_queue_finished_jobs").enqueue(at: Time.utc(2026, 12, 1, 3))
      job = SolidQueue::Job.last
      aj = ActiveJob::Base.deserialize(job.arguments.merge("provider_job_id" => job.id))
      expect(aj.class.name).to eq("SolidQueue::RecurringJob")
      expect(aj.cronmonitor_tag).to include("key" => "clear_solid_queue_finished_jobs", "occurrence" => "2026-12-01T03:00:00Z")
    end

    it "tag: ad-hoc perform_later untagged (Solid Queue)" do
      SolidQueue::RecurringTask.create!(key: "sq_nightly", schedule: "0 3 * * *", class_name: "SqTaggedJob", static: true)
      SqTaggedJob.perform_later
      job = SolidQueue::Job.last
      aj = ActiveJob::Base.deserialize(job.arguments.merge("provider_job_id" => job.id))
      expect(aj.cronmonitor_tag).to be_nil
    end

    it "tag: tag survives a Solid Queue retry_on" do
      SolidQueue::RecurringTask.create!(key: "sq_retry", schedule: "0 3 * * *", class_name: "SqRetryingJob", static: true)
      SolidQueue::RecurringTask.find_by(key: "sq_retry").enqueue(at: Time.utc(2026, 12, 1, 3))
      first = SolidQueue::Job.last
      ActiveJob::Base.execute(first.arguments.merge("provider_job_id" => first.id))
      retried = SolidQueue::Job.where.not(id: first.id).last
      expect(retried).not_to be_nil
      expect(retried.arguments["cronmonitor"]).to eq("key" => "sq_retry", "source" => "solid_queue",
                                                     "occurrence" => "2026-12-01T03:00:00Z", "next_due_at" => "2026-12-02T03:00:00Z")
      # The retry has no RecurringExecution row: the tag came from serialize.
      expect(SolidQueue::RecurringExecution.where(job_id: retried.id)).to be_empty
    end
  end
end
