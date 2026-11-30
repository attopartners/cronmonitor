# frozen_string_literal: true

require "atto_cronmonitor/schedule"

module AttoCronmonitor
  # Schedule extraction (spec §9.4, plan 3.3): each scheduler's jobs as the
  # `jobs` of a sync payload. One module per scheduler; each answers
  # `available?` and `jobs(config:, now:)`.
  module Schedules
    module_function

    # Raised when a scheduler's schedule can't be read in this process.
    class Unreadable < StandardError; end

    # Keys the worker accepts, and that the app hasn't ignored. Pings for any
    # other key would make an unregistered check that can still alert.
    def reportable_key?(key, config = AttoCronmonitor.config)
      key = key.to_s
      !key.empty? && !key.include?("|") && key.length <= 200 && !config.ignored?(key)
    end

    # Common job fields: thresholds from the initializer; nil when ignored or unusable.
    def job(config, key, klass, fields, paused: false)
      key = key.to_s
      return nil unless reportable_key?(key, config)

      settings = config.settings_for(key)
      {
        "key" => key,
        "class" => klass&.to_s,
        "paused" => paused ? true : false,
        "grace_seconds" => settings.grace_seconds,
        "max_runtime_seconds" => settings.max_runtime_seconds,
      }.merge(fields)
    end

    # sidekiq-cron 1.0.4 – 1.12: Sidekiq::Cron::Job.all reads Redis, so YAML-
    # and code-defined jobs both appear. Disabled jobs sync as paused.
    module SidekiqCron
      SOURCE = "sidekiq_cron"
      # Gems whose hooks report this source's runs (Tagging::RANGES).
      GEMS = %w[sidekiq-cron].freeze

      module_function

      def readable?
        true
      end

      def available?
        defined?(::Sidekiq::Cron::Job) ? true : false
      end

      def jobs(config:, now: Time.now.utc)
        ::Sidekiq::Cron::Job.all.map do |j|
          fields = Schedule.cron_fields(j.cron, Schedule.parse_cron(j.cron), now: now)
          Schedules.job(config, j.name, j.klass, fields, paused: j.status.to_s == "disabled")
        end.compact
      end
    end

    # sidekiq-scheduler 3.2.2 – 5.0.6: the loaded schedule. cron → cron kind;
    # every / interval → interval kind; one-shot at / in → ignored.
    module SidekiqScheduler
      SOURCE = "sidekiq_scheduler"
      GEMS = %w[sidekiq-scheduler].freeze
      TYPES = %w[cron every at in interval].freeze # the scheduler's own precedence

      module_function

      def available?
        defined?(::SidekiqScheduler::Scheduler) && ::Sidekiq.respond_to?(:schedule) ? true : false
      end

      # Only a process whose scheduler is enabled has the schedule: both
      # 3.2.2 and 5.0.6 set Sidekiq.schedule only then (Manager#initialize).
      # Anywhere else an empty list would read as "every job removed".
      def readable?
        sched = ::SidekiqScheduler::Scheduler
        instance = sched.respond_to?(:instance) ? sched.instance : nil
        return false if instance.nil? || !instance.enabled

        !::Sidekiq.schedule.nil?
      rescue StandardError
        false
      end

      def jobs(config:, now: Time.now.utc)
        raise Unreadable, "sidekiq-scheduler isn't enabled in this process" unless readable?

        ::Sidekiq.schedule.map do |name, spec|
          spec = stringify(spec)
          next nil unless env_matches?(spec)

          type = TYPES.find { |t| !spec[t].nil? && spec[t].to_s.length.positive? }
          next nil if type.nil? || %w[at in].include?(type)

          text, = Array(spec[type])
          fields =
            if type == "cron"
              Schedule.cron_fields(text, Schedule.parse_cron(text), now: now)
            else
              secs = Schedule.duration_seconds(text)
              next nil if secs.nil? || secs <= 0

              Schedule.interval_fields(text, secs)
            end
          Schedules.job(config, name, spec["class"] || name, fields, paused: !enabled?(name, spec))
        end.compact
      end

      def enabled?(name, spec)
        sched = ::SidekiqScheduler::Scheduler
        return sched.instance.job_enabled?(name) != false if sched.respond_to?(:instance) && sched.instance
        return sched.job_enabled?(name) != false if sched.respond_to?(:job_enabled?)

        spec.fetch("enabled", true) != false
      rescue StandardError
        spec.fetch("enabled", true) != false
      end

      def env_matches?(spec)
        envs = spec["rails_env"]
        return true if envs.nil?

        Array(envs).map(&:to_s).include?((defined?(::Rails) && ::Rails.env.to_s) || ENV["RAILS_ENV"].to_s)
      end

      def stringify(hash)
        hash.each_with_object({}) { |(k, v), h| h[k.to_s] = v }
      end
    end

    # Solid Queue 1.1.4 – 1.7.0: the recurring tasks the scheduler registered,
    # each with its own default time zone (1.7).
    module SolidQueue
      SOURCE = "solid_queue"
      # Solid Queue runs every job through ActiveJob, whose hook reports it.
      GEMS = %w[solid_queue activejob].freeze

      module_function

      def readable?
        true
      end

      def available?
        defined?(::SolidQueue::RecurringTask) ? true : false
      end

      def jobs(config:, now: Time.now.utc)
        ::SolidQueue::RecurringTask.all.map do |task|
          cron = zoned_cron(task)
          zone = cron && Schedule.zone_of(cron)
          fields = Schedule.cron_fields(task.schedule, cron, now: now, zone: zone)
          Schedules.job(config, task.key, task.class_name || "command", fields)
        end.compact
      end

      def zoned_cron(task)
        cron =
          if task.respond_to?(:parsed_schedule_with_time_zone, true)
            task.send(:parsed_schedule_with_time_zone)
          else
            task.send(:parsed_schedule)
          end
        cron.is_a?(::Fugit::Cron) ? cron : nil
      rescue StandardError
        nil
      end
    end

    ALL = [SidekiqCron, SidekiqScheduler, SolidQueue].freeze
  end
end
