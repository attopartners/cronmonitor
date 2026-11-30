# frozen_string_literal: true

require "socket"

module AttoCronmonitor
  # Discovery and sync (spec §9.4, plan 3.7). Sync runs only in the process
  # that owns the schedule:
  #
  # - sidekiq-cron / sidekiq-scheduler: Sidekiq server processes (the cron
  #   poller and Rufus run there), from Sidekiq's :startup event, which
  #   configure_server only registers in a server process.
  # - Solid Queue: SolidQueue.on_scheduler_start, in the scheduler process,
  #   whether the supervisor runs standalone or inside Puma.
  #
  # The first sync is a boot sync (`boot: true`); after that, every 30 minutes
  # from a background thread in that process.
  module Syncer
    INTERVAL = 30 * 60
    # sidekiq-scheduler loads its schedule in its own :startup hook, which may
    # run after ours: give it a moment before the boot sync.
    BOOT_DELAY = 10

    module_function

    def sync_path
      "/api/v1/sync"
    end

    # Register boot hooks for whichever schedulers are loaded. Returns what it registered.
    def register!
      registered = []
      sidekiq_sources = [Schedules::SidekiqCron, Schedules::SidekiqScheduler].select(&:available?)
      if defined?(::Sidekiq) && sidekiq_sources.any?
        ::Sidekiq.configure_server do |config|
          config.on(:startup) { start(sidekiq_sources) }
        end
        registered << :sidekiq_startup
      end
      if Schedules::SolidQueue.available? && ::SolidQueue.respond_to?(:on_scheduler_start)
        ::SolidQueue.on_scheduler_start { start([Schedules::SolidQueue]) }
        registered << :solid_queue_scheduler_start
      end
      registered
    end

    # Boot sync, then every INTERVAL, from one background thread.
    def start(sources, delay: BOOT_DELAY, interval: INTERVAL)
      stop
      @thread = Thread.new do
        sleep(delay) if delay.positive?
        boot = true
        loop do
          sync_now(sources, boot: boot)
          boot = false
          sleep(interval)
        end
      end
      @thread.name = "atto_cronmonitor_sync" if @thread.respond_to?(:name=)
      @thread.report_on_exception = false if @thread.respond_to?(:report_on_exception=)
      @thread
    rescue StandardError => e
      Tagging.log_error("sync start", e)
      nil
    end

    def stop
      @thread&.kill
      @thread = nil
    end

    # One sync per source. A source whose schedule can't be read sends
    # nothing: an empty sync would tell the worker every job was removed.
    def sync_now(sources, boot:)
      transport = AttoCronmonitor.transport
      return [] unless transport

      sources.map do |source|
        # Not this process's schedule (sidekiq-scheduler disabled here): no sync.
        next nil if source.respond_to?(:readable?) && !source.readable?

        payload = Reporting.safely(nil) { payload_for(source, boot: boot) }
        next nil unless payload

        transport.deliver(sync_path, payload)
        payload
      end.compact
    end

    def payload_for(source, boot:, now: Time.now.utc)
      id = AttoCronmonitor.identity
      revision = ENV["SENTRY_RELEASE"]
      payload = {
        "cluster" => id.cluster.to_s,
        "namespace" => id.namespace.to_s,
        "source" => source::SOURCE,
        "revision" => revision.nil? || revision.empty? ? nil : revision.to_s[0, 200],
        "hostname" => Socket.gethostname.to_s[0, 253],
        "boot" => boot ? true : false,
        "jobs" => source.jobs(config: AttoCronmonitor.config, now: now),
      }
      unsupported = unsupported_for(source)
      payload["unsupported"] = unsupported if unsupported
      payload
    end

    # The source's gems that are outside their tested range ("sidekiq-cron
    # 1.13.0"), so its runs go unreported: the worker shows "unsupported
    # version" on its checks. Left out of the payload when all are supported.
    def unsupported_for(source)
      gems = source.const_defined?(:GEMS, false) ? source::GEMS : []
      found = gems.filter_map { |g| Tagging.unsupported_version(g) }
      found.empty? ? nil : found.join(", ")[0, 200]
    end
  end

  # What the Railtie runs after the app has initialized.
  module Setup
    module_function

    # Install the hooks for whichever schedulers are loaded, and the sync
    # boot hooks. Nothing at all when the gem is off. Returns what it installed.
    def install!
      return [] unless AttoCronmonitor.enabled?

      installed = Reporting.safely([]) { Tagging.install! + Reporting.install! + Syncer.register! }
      AttoCronmonitor.logger.info("cronmonitor: installed #{installed.empty? ? "nothing (no scheduler loaded)" : installed.join(", ")}")
      installed
    end
  end
end
