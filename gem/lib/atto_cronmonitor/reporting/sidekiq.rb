# frozen_string_literal: true

require "digest"

module AttoCronmonitor
  module Reporting
    # Plain Sidekiq workers (spec §9.3, plan 3.6) and the Sidekiq side of
    # ActiveJob finality.
    #
    # Attempt identity under Sidekiq: the death handler has to name the same
    # attempt the server middleware reported, but Sidekiq's retry code parses
    # the job afresh, so nothing the middleware writes onto the payload reaches
    # it. The attempt_id is therefore derived from (jid, retry_count at the
    # start of the execution), which both sides can compute: each execution
    # still gets its own id, and an HTTP retry of a ping reuses it.
    module SidekiqSupport
      WRAPPERS = %w[
        ActiveJob::QueueAdapters::SidekiqAdapter::JobWrapper
        Sidekiq::ActiveJob::Wrapper
      ].freeze

      module_function

      def active_job?(msg)
        WRAPPERS.include?(msg["class"].to_s) || msg.key?("wrapped")
      end

      # The tag of a payload: top level (plain workers, and ActiveJob payloads
      # tagged at enqueue) or inside the ActiveJob hash (retry_on re-enqueues).
      def tag_of(msg)
        top = Tagging.valid(msg[Tagging::KEY])
        return top if top

        aj = msg["args"].is_a?(Array) ? msg["args"].first : nil
        aj.is_a?(Hash) ? Tagging.valid(aj[Tagging::KEY]) : nil
      end

      # The attempt this execution is, from the payload as it was when it started.
      def attempt_id(jid, retry_count_at_start)
        hex = Digest::SHA1.hexdigest("cronmonitor:#{jid}:#{retry_count_at_start.nil? ? "first" : retry_count_at_start}")
        "#{hex[0, 8]}-#{hex[8, 4]}-5#{hex[13, 3]}-#{(hex[16, 2].to_i(16) & 0x3f | 0x80).to_s(16)}#{hex[18, 2]}-#{hex[20, 12]}"
      end

      def attempt_id_for(msg)
        attempt_id(msg["jid"], msg.key?("retry_count") ? msg["retry_count"] : nil)
      end

      # In the death handler, retry_count has already been set for the
      # execution that just failed: 0 after the first one, n + 1 after retry n.
      def dead_attempt_id(msg)
        count = msg["retry_count"]
        before = count.nil? || count.to_i <= 0 ? nil : count.to_i - 1
        attempt_id(msg["jid"], before)
      end
    end

    # Server middleware: exposes the payload to the ActiveJob hook on this
    # thread, and reports plain workers (ActiveJob jobs report from inside
    # ActiveJob, where retry_on/discard_on decide).
    class SidekiqServerMiddleware
      def call(_worker, msg, _queue)
        previous = Thread.current[SIDEKIQ_MSG]
        Thread.current[SIDEKIQ_MSG] = msg
        run = Reporting.safely(nil) { start_plain(msg) }
        begin
          result = yield
        rescue Exception => e # rubocop:disable Lint/RescueException
          unless Reporting.shutdown?(e)
            Reporting.safely { run&.failure(e, final: Reporting.sidekiq_final?(msg)) }
          end
          raise
        end
        Reporting.safely { run&.success }
        result
      ensure
        Thread.current[SIDEKIQ_MSG] = previous
      end

      private

      def start_plain(msg)
        return nil if !msg.is_a?(Hash) || SidekiqSupport.active_job?(msg)

        tag = Tagging.valid(msg[Tagging::KEY])
        return nil unless tag && AttoCronmonitor.transport

        run = Run.new(tag, msg["jid"], attempt_id: SidekiqSupport.attempt_id_for(msg))
        run.start
        run
      end
    end

    # Sidekiq death handler (5.1+): a job that exhausted its retries promotes
    # its last attempt to final (spec §7.5), plain and ActiveJob-wrapped alike.
    DEATH_HANDLER = lambda do |msg, exception|
      Reporting.safely do
        next unless msg.is_a?(Hash) && AttoCronmonitor.transport

        tag = SidekiqSupport.tag_of(msg)
        next unless tag

        error = exception || StandardError.new("#{msg["error_class"]}: #{msg["error_message"]}")
        Run.new(tag, msg["jid"], attempt_id: SidekiqSupport.dead_attempt_id(msg))
           .failure(error, final: true)
      end
    end

    module_function

    def install_sidekiq_server
      add = lambda do |config|
        config.server_middleware do |chain|
          chain.add(SidekiqServerMiddleware) unless chain.exists?(SidekiqServerMiddleware)
        end
        handlers = config.respond_to?(:death_handlers) ? config.death_handlers : nil
        handlers << DEATH_HANDLER if handlers && !handlers.include?(DEATH_HANDLER)
      end
      # Sidekiq 7 keeps both on its default configuration; 5.x/6.x on the
      # module itself (what configure_server yields in a server process).
      add.call(::Sidekiq.respond_to?(:default_configuration) ? ::Sidekiq.default_configuration : ::Sidekiq)
      :sidekiq_server
    end
  end
end
