# frozen_string_literal: true

require "securerandom"
require "time"

module AttoCronmonitor
  # Reporting attempts and deciding "final" (spec §9.3, plan 3.5).
  #
  # Only tagged jobs (scheduled runs, §9.2) are reported. Each execution is one
  # attempt with a fresh attempt_id: start before anything else, then success
  # or failure. Every hook rescues its own errors; the job's exception is always
  # re-raised unchanged, and nothing here changes what ActiveJob's handlers decide.
  module Reporting
    MAX_ERROR = 4096
    SIDEKIQ_MSG = :atto_cronmonitor_sidekiq_msg

    module_function

    def deliver_ping(payload)
      t = AttoCronmonitor.transport
      t&.deliver("/api/v1/ping", payload)
    rescue StandardError => e
      Tagging.log_error("ping", e)
    end

    def now_iso
      Time.now.utc.iso8601(3)
    end

    def error_text(exception, suffix = nil)
      text = "#{exception.class}: #{exception.message}"
      text = "#{text} | #{suffix}" if suffix
      text.length > MAX_ERROR ? "#{text[0, MAX_ERROR - 1]}…" : text
    rescue StandardError
      exception.class.to_s
    end

    # The Sidekiq payload of the job running on this thread, set by
    # SidekiqServerMiddleware (reporting/sidekiq.rb); nil outside Sidekiq.
    def sidekiq_msg
      Thread.current[SIDEKIQ_MSG]
    end

    # Sidekiq's own rule (JobRetry): with `retry` false, or retries used up,
    # the job dies now. Otherwise Sidekiq will retry it, and the death handler
    # promotes the attempt if it later dies.
    def sidekiq_final?(msg)
      retry_opt = msg["retry"]
      return true if retry_opt == false

      max = retry_opt.is_a?(Integer) ? retry_opt : sidekiq_default_max_retries
      return true if max <= 0

      next_count = msg.key?("retry_count") ? msg["retry_count"].to_i + 1 : 0
      next_count >= max
    end

    def sidekiq_default_max_retries
      if ::Sidekiq.respond_to?(:default_configuration)
        (::Sidekiq.default_configuration[:max_retries] || 25).to_i
      elsif ::Sidekiq.respond_to?(:[]) # 6.5 deprecates Sidekiq.options
        (::Sidekiq[:max_retries] || 25).to_i
      elsif ::Sidekiq.respond_to?(:options)
        (::Sidekiq.options[:max_retries] || 25).to_i
      else
        25
      end
    rescue StandardError
      25
    end

    # Sidekiq raises Sidekiq::Shutdown into jobs still running when a deploy
    # outlasts its shutdown timeout, then requeues them unchanged (same jid,
    # same retry_count). That is not an outcome: report nothing, and the
    # re-run continues the same attempt. Walks `cause` as Sidekiq's own
    # JobRetry#exception_caused_by_shutdown? does.
    def shutdown?(exception)
      return false unless defined?(::Sidekiq::Shutdown)

      seen = []
      e = exception
      while e && !seen.include?(e.object_id) && seen.size < 20
        return true if e.is_a?(::Sidekiq::Shutdown)

        seen << e.object_id
        e = e.respond_to?(:cause) ? e.cause : nil
      end
      false
    end

    # One reported execution of a tagged job.
    class Run
      attr_reader :attempt_id
      attr_accessor :exception, :handled, :retry_attempted, :retry_confirmed, :retry_error

      def initialize(tag, jid, attempt_id: nil)
        @tag = tag
        # Solid Queue's provider_job_id is the Integer job id; the worker
        # takes jid as a string (and refuses anything else with a 400).
        @jid = jid.nil? ? nil : jid.to_s
        @attempt_id = attempt_id || SecureRandom.uuid
        @check = AttoCronmonitor.check_key(tag["source"], tag["key"])
        @retry_attempted = false
        @retry_confirmed = nil
      end

      def start
        send_event("start", "next_due_at" => @tag["next_due_at"])
      end

      def success
        send_event("success")
      end

      def failure(exception, final:, suffix: nil)
        send_event("failure", "final" => final ? true : false, "error" => Reporting.error_text(exception, suffix))
      end

      private

      def send_event(event, extra = {})
        Reporting.deliver_ping(
          {
            "check" => @check.to_s,
            "event" => event,
            "attempt_id" => @attempt_id.to_s,
            "jid" => @jid,
            "occurrence" => @tag["occurrence"]&.to_s,
            "at" => Reporting.now_iso,
          }.merge(extra).reject { |_, v| v.nil? },
        )
      end
    end

    # Prepended to ActiveJob::Base, after Tagging::ActiveJobHook.
    module ActiveJobHook
      # Outermost: start before deserialization, outcome from what the inner hooks saw.
      def perform_now
        tag = cronmonitor_tag if respond_to?(:cronmonitor_tag)
        run = tag && AttoCronmonitor.transport ? begin_run(tag) : nil
        return super unless run

        @cronmonitor_run = run
        begin
          result = super
        rescue Exception => e # rubocop:disable Lint/RescueException
          Reporting.safely { left_perform_now(run, e) }
          raise
        end
        Reporting.safely { returned(run) }
        result
      ensure
        @cronmonitor_run = nil
      end

      # Sees the raw exception before any handler consumes it: perform errors
      # and deserialization errors alike.
      def rescue_with_handler(exception)
        run = @cronmonitor_run
        return super unless run

        run.exception ||= exception
        handled = super
        run.handled = handled ? true : false
        handled
      end

      # Records whether the retry was actually enqueued (spec §9.3).
      def retry_job(options = {})
        run = @cronmonitor_run
        return super unless run

        run.retry_attempted = true
        before = provider_job_id
        begin
          result = super
        rescue Exception => e # rubocop:disable Lint/RescueException
          run.retry_confirmed = false
          run.retry_error = e
          raise
        end
        run.retry_confirmed = Reporting.safely(false) { Reporting.confirmed_enqueue?(self, result, before) }
        result
      end

      private

      def begin_run(tag)
        Reporting.safely(nil) do
          # Under Sidekiq the attempt id is derived from the payload, so the
          # death handler can promote this attempt (reporting/sidekiq.rb).
          msg = Reporting.sidekiq_msg
          id = msg && msg["jid"] ? SidekiqSupport.attempt_id_for(msg) : nil
          run = Run.new(tag, provider_job_id || job_id, attempt_id: id)
          run.start
          run
        end
      end

      # super returned: either no exception, or a handler handled it.
      def returned(run)
        if run.exception.nil?
          run.success
        elsif run.retry_attempted && run.retry_confirmed
          run.failure(run.exception, final: false)
        elsif run.retry_attempted
          run.failure(run.exception, final: true, suffix: "retry enqueue failed: #{retry_failure_text(run)}")
        else
          # Handled without a retry: discard_on (DeserializationError included),
          # or retry_on with a block once attempts are used up.
          run.failure(run.exception, final: true)
        end
      end

      # An exception left perform_now: no handler, a handler that re-raised
      # (retry_on with attempts used up), or a retry enqueue that raised.
      def left_perform_now(run, error)
        return if Reporting.shutdown?(error) || Reporting.shutdown?(run.exception)

        exception = run.exception || error
        if run.retry_attempted && !run.retry_confirmed
          run.failure(exception, final: true, suffix: "retry enqueue failed: #{retry_failure_text(run)}")
        elsif (msg = Reporting.sidekiq_msg)
          run.failure(exception, final: Reporting.sidekiq_final?(msg))
        elsif Reporting.sidekiq_adapter?(self.class)
          # On Sidekiq without its payload (the server middleware missing):
          # Sidekiq retries by default, and its death handler promotes the
          # attempt if it dies, so this isn't final.
          run.failure(exception, final: false)
        else
          # Solid Queue doesn't retry by itself (the job becomes a failed
          # execution), and nor do the other adapters (async, inline).
          run.failure(exception, final: true)
        end
      end

      def retry_failure_text(run)
        run.retry_error ? "#{run.retry_error.class}: #{run.retry_error.message}" : "not enqueued"
      end
    end

    # Retry enqueue confirmation by Rails version (spec §9.3). `result` is what
    # retry_job returned: the job enqueued (Rails 7.1+ enqueues a dup of the
    # job and returns it, or false), or false/self from #enqueue.
    def confirmed_enqueue?(job, result, provider_id_before)
      return false if result == false || result.nil?

      enqueued = result.is_a?(::ActiveJob::Base) ? result : job
      if enqueued.respond_to?(:successfully_enqueued?) # Rails 7.1+
        enqueued.successfully_enqueued? ? true : false
      elsif ::ActiveJob.gem_version >= Gem::Version.new("6.1")
        true # #enqueue returned something other than false
      else
        # Rails 5.2 – 6.0: enqueue returns self even when a before_enqueue
        # callback aborts. The adapter sets provider_job_id on a real push.
        after = enqueued.provider_job_id
        !after.nil? && after != provider_id_before
      end
    end

    # Run a block, logging and swallowing any error (the gem must never break a job).
    def safely(fallback = nil)
      yield
    rescue StandardError => e
      Tagging.log_error("reporting", e)
      fallback
    end

    def sidekiq_adapter?(job_class)
      adapter = job_class.respond_to?(:queue_adapter) ? job_class.queue_adapter : nil
      name = adapter.is_a?(Class) ? adapter.name : adapter.class.name
      name.to_s.include?("Sidekiq")
    rescue StandardError
      false
    end

    # ActiveJob reporting rides on the tagging hook (it reads the job's tag),
    # and on Sidekiq the server middleware supplies the retry state.
    def install!
      installed = []
      if defined?(::ActiveJob::Base) && Tagging.active_job_hooked?
        ::ActiveJob::Base.prepend(ActiveJobHook) unless ::ActiveJob::Base <= ActiveJobHook
        installed << :active_job_reporting
      end
      installed << install_sidekiq_server if defined?(::Sidekiq)
      installed
    end
  end
end

require "atto_cronmonitor/reporting/sidekiq"
