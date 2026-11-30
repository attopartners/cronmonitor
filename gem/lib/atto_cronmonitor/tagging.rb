# frozen_string_literal: true

require "atto_cronmonitor/schedule"

module AttoCronmonitor
  # Linking an execution to its schedule entry (spec §9.2, plan 3.4).
  #
  # When a scheduler enqueues a scheduled run, the gem attaches a schedule tag
  # `{ "key" => job key, "occurrence" => ISO time, "source" => source }` to the
  # job, and the tag travels with it, so every kind of retry keeps it. An
  # ad-hoc enqueue (`perform_later`, the Sidekiq web UI's "enqueue now") has no
  # tag and is never reported: it must not satisfy a missed scheduled run.
  #
  # - sidekiq-cron: around `Job#test_and_enque_for_time!(time)`, the poller's
  #   entry point. It calls `enque!` with no argument, so the occurrence comes
  #   from the cron's previous time at `time`, not from `enque!`.
  # - sidekiq-scheduler: around `Scheduler#idempotent_job_enqueue(name, time, config)`.
  # - Both: a Sidekiq client middleware writes the tag into the payload, and
  #   into the serialized ActiveJob hash (`args[0]`), which ActiveJob passes
  #   back to `deserialize`.
  # - ActiveJob: `serialize` writes the job's tag back, so a `retry_on`
  #   re-enqueue carries it; `deserialize` reads it.
  # - Solid Queue: nothing at enqueue. On deserialize, for job classes in the
  #   recurring config only, the RecurringExecution row for the job gives it.
  #
  # Hooks are version-guarded: outside the tested ranges nothing is installed
  # and the gem falls back to sync only. The sync says so (`unsupported`), and
  # the dashboard shows "unsupported version" on those checks.
  module Tagging
    KEY = "cronmonitor"
    THREAD_KEY = :atto_cronmonitor_tag

    RANGES = {
      "sidekiq-cron" => [Gem::Version.new("1.0.4"), Gem::Version.new("1.13")],
      "sidekiq-scheduler" => [Gem::Version.new("3.2.2"), Gem::Version.new("5.1")],
      "solid_queue" => [Gem::Version.new("1.1.4"), Gem::Version.new("1.8")],
      "activejob" => [Gem::Version.new("5.2"), Gem::Version.new("8.2")],
    }.freeze
    CLASS_KEY = :atto_cronmonitor_tag_class

    module_function

    def current
      Thread.current[THREAD_KEY]
    end

    # Run the block with `tag` as the thread's current tag (nil: no tag), for
    # jobs of `klass` only: a job that the scheduled job's enqueue callbacks
    # enqueue in turn doesn't inherit the tag.
    def with(tag, klass = nil)
      previous = [Thread.current[THREAD_KEY], Thread.current[CLASS_KEY]]
      Thread.current[THREAD_KEY] = tag
      Thread.current[CLASS_KEY] = klass&.to_s
      yield
    ensure
      Thread.current[THREAD_KEY], Thread.current[CLASS_KEY] = previous
    end

    # The current tag if it belongs to a job of class `class_name`.
    def current_for(class_name)
      tag = Thread.current[THREAD_KEY]
      return nil if tag.nil?

      expected = Thread.current[CLASS_KEY]
      expected.nil? || expected == class_name.to_s ? tag : nil
    end

    # `next_due` is the occurrence after this one, computed where the schedule
    # is known (the scheduler process), so the job's start can carry it (§7.3).
    def tag(source, key, occurrence, next_due = nil)
      return nil if key.nil? || occurrence.nil?
      # Ignored, or a key the sync would drop: never reported (no ping).
      return nil unless Schedules.reportable_key?(key)

      t = { "key" => key.to_s, "occurrence" => Schedule.iso(occurrence), "source" => source }
      t["next_due_at"] = Schedule.iso(next_due) if next_due
      t
    end

    # A tag read back from a payload, or nil if it isn't one.
    def valid(value)
      return nil unless value.is_a?(Hash) && value["key"].is_a?(String) && value["source"].is_a?(String)

      value
    end

    def supported?(gem_name)
      spec = Gem.loaded_specs[gem_name]
      return false unless spec

      lo, hi = RANGES.fetch(gem_name)
      ok = spec.version >= lo && spec.version < hi
      unless ok
        AttoCronmonitor.logger.warn(
          "cronmonitor: #{gem_name} #{spec.version} is outside the tested range " \
          "#{lo}–<#{hi}; its runs won't be reported (sync only)",
        )
      end
      ok
    end

    # "sidekiq-cron 1.13.0" when that gem is loaded but outside its tested
    # range, else nil. Not loaded is nil: there is nothing to warn about.
    def unsupported_version(gem_name)
      spec = Gem.loaded_specs[gem_name]
      return nil unless spec

      lo, hi = RANGES.fetch(gem_name)
      spec.version >= lo && spec.version < hi ? nil : "#{gem_name} #{spec.version}"
    end

    def log_error(where, error)
      AttoCronmonitor.logger.error("cronmonitor: #{where}: #{error.class}: #{error.message}")
    rescue StandardError
      nil
    end

    # --- installation -------------------------------------------------------

    def install!
      installed = []
      installed << install_sidekiq_cron if defined?(::Sidekiq::Cron::Job) && supported?("sidekiq-cron")
      installed << install_sidekiq_scheduler if defined?(::SidekiqScheduler::Scheduler) && supported?("sidekiq-scheduler")
      installed << install_sidekiq_middleware if defined?(::Sidekiq) && (installed.any? || defined?(::ActiveJob))
      installed << install_active_job if defined?(::ActiveJob::Base) && supported?("activejob")
      installed.compact
    end

    def active_job_hooked?
      defined?(::ActiveJob::Base) && ::ActiveJob::Base <= ActiveJobHook ? true : false
    end

    def install_sidekiq_cron
      ::Sidekiq::Cron::Job.prepend(SidekiqCronHook) unless ::Sidekiq::Cron::Job <= SidekiqCronHook
      :sidekiq_cron
    end

    def install_sidekiq_scheduler
      klass = ::SidekiqScheduler::Scheduler
      klass.prepend(SidekiqSchedulerHook) unless klass <= SidekiqSchedulerHook
      :sidekiq_scheduler
    end

    def install_sidekiq_middleware
      add = lambda do |chain|
        chain.add(ClientMiddleware) unless chain.exists?(ClientMiddleware)
      end
      if ::Sidekiq.respond_to?(:default_configuration)
        ::Sidekiq.default_configuration.client_middleware(&add)
      else
        ::Sidekiq.configure_client { |c| c.client_middleware(&add) }
        ::Sidekiq.configure_server { |c| c.client_middleware(&add) }
      end
      :sidekiq_middleware
    end

    def install_active_job
      ::ActiveJob::Base.prepend(ActiveJobHook) unless ::ActiveJob::Base <= ActiveJobHook
      :active_job
    end

    # --- hooks ----------------------------------------------------------------

    # Prepended to Sidekiq::Cron::Job.
    module SidekiqCronHook
      def test_and_enque_for_time!(time)
        tag =
          begin
            cron = Schedule.parse_cron(self.cron)
            occurrence = cron && Schedule.previous_occurrence(cron, time, strict: true)
            Tagging.tag("sidekiq_cron", name, occurrence, occurrence && Schedule.next_occurrence(cron, occurrence))
          rescue StandardError => e
            Tagging.log_error("sidekiq-cron tag", e)
            nil
          end
        Tagging.with(tag, klass) { super }
      end
    end

    # Prepended to SidekiqScheduler::Scheduler. `time` is the occurrence:
    # 5.x rounds a cron fire time to its slot itself; 3.x passes Rufus's
    # trigger time, which is rounded here.
    module SidekiqSchedulerHook
      def idempotent_job_enqueue(job_name, time, config)
        tag =
          begin
            t = time.respond_to?(:to_t) ? time.to_t : time
            # The config passed here has been through sanitize_job_config (no
            # "cron"); the schedule itself says whether this entry is a cron.
            entry = (::Sidekiq.schedule || {})[job_name] || {}
            cron_text = entry["cron"] || entry[:cron]
            next_due = nil
            if cron_text
              cron = Schedule.parse_cron(Array(cron_text).first)
              if cron
                t = Schedule.previous_occurrence(cron, t)
                next_due = t && Schedule.next_occurrence(cron, t)
              end
            end
            Tagging.tag("sidekiq_scheduler", job_name, t, next_due)
          rescue StandardError => e
            Tagging.log_error("sidekiq-scheduler tag", e)
            nil
          end
        klass = (config.is_a?(Hash) && (config["class"] || config[:class])) || job_name
        Tagging.with(tag, klass) { super }
      end
    end

    # Sidekiq client middleware: writes the thread's tag into the payload, and
    # into the ActiveJob hash when the payload wraps one.
    class ClientMiddleware
      def call(_worker_class, msg, _queue, _redis_pool = nil)
        tag = msg.is_a?(Hash) ? Tagging.current_for((msg["wrapped"] || msg["class"]).to_s) : nil
        if tag
          begin
            msg[KEY] ||= tag
            aj = msg["args"].is_a?(Array) ? msg["args"].first : nil
            aj[KEY] ||= tag if aj.is_a?(Hash) && aj.key?("job_class")
          rescue StandardError => e
            Tagging.log_error("client middleware", e)
          end
        end
        yield
      end
    end

    # Prepended to ActiveJob::Base.
    module ActiveJobHook
      attr_accessor :cronmonitor_tag

      def serialize
        data = super
        begin
          tag = cronmonitor_tag || Tagging.current_for(self.class.name)
          data[KEY] = tag if tag && data.is_a?(Hash)
        rescue StandardError => e
          Tagging.log_error("serialize", e)
        end
        data
      end

      def deserialize(job_data)
        super.tap do
          begin
            self.cronmonitor_tag = Tagging.valid(job_data[KEY]) if job_data.is_a?(Hash)
            self.cronmonitor_tag ||= SolidQueueLookup.tag_for(self)
          rescue StandardError => e
            Tagging.log_error("deserialize", e)
          end
        end
      end
    end

    # Solid Queue: no hook at enqueue. A scheduled run's job has a
    # RecurringExecution row (task_key, run_at) keyed by its job id.
    module SolidQueueLookup
      module_function

      def tag_for(job)
        return nil unless enabled? && job.provider_job_id
        return nil unless recurring_classes.include?(job.class.name)

        exec = ::SolidQueue::RecurringExecution.find_by(job_id: job.provider_job_id)
        return nil unless exec

        cron = cron_for(exec.task_key)
        Tagging.tag("solid_queue", exec.task_key, exec.run_at, cron && Schedule.next_occurrence(cron, exec.run_at))
      end

      def enabled?
        return @enabled if defined?(@enabled)

        @enabled = defined?(::SolidQueue::RecurringExecution) && Tagging.supported?("solid_queue") ? true : false
      end

      # Class names in the recurring config, refreshed every 10 minutes. A
      # command task (no class_name) runs as RecurringTask.default_job_class
      # (SolidQueue::RecurringJob), as Rails 8's clear_solid_queue_finished_jobs does.
      def recurring_classes
        refresh
        @classes
      end

      # The task's zoned Fugit cron, cached with the class list.
      def cron_for(task_key)
        refresh
        return @crons[task_key] if @crons.key?(task_key)

        task = ::SolidQueue::RecurringTask.find_by(key: task_key)
        @crons[task_key] = task && Schedules::SolidQueue.zoned_cron(task)
      end

      def refresh
        now = Process.clock_gettime(Process::CLOCK_MONOTONIC)
        return unless @classes.nil? || now - @loaded_at > 600

        names = ::SolidQueue::RecurringTask.distinct.pluck(:class_name)
        classes = names.compact
        if names.include?(nil) && ::SolidQueue::RecurringTask.respond_to?(:default_job_class)
          classes << ::SolidQueue::RecurringTask.default_job_class.name
        end
        @classes = classes
        @crons = {}
        @loaded_at = now
      end

      def reset!
        @classes = nil
        @crons = {}
        remove_instance_variable(:@enabled) if defined?(@enabled)
      end
    end
  end
end
