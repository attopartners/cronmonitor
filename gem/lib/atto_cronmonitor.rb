# frozen_string_literal: true

begin
  require "logger"
rescue LoadError
  # Ruby 4 bundles logger as a gem rather than a default one; every Rails app
  # has it through ActiveSupport, and without it we fall back to StderrLogger.
end
require "atto_cronmonitor/version"
require "atto_cronmonitor/config"
require "atto_cronmonitor/identity"
require "atto_cronmonitor/transport"
require "atto_cronmonitor/schedules"
require "atto_cronmonitor/tagging"
require "atto_cronmonitor/reporting"

# Reports scheduled-job runs to cronmonitor (docs/specs/2026-11-30-cronmonitor-design.md §9).
module AttoCronmonitor
  # Minimal logger for processes without the logger gem.
  class StderrLogger
    %i[debug info warn error].each do |level|
      define_method(level) { |msg = nil| $stderr.puts("[atto_cronmonitor] #{level.upcase} #{msg}") }
    end
  end

  LOCK = Mutex.new

  class << self
    def config
      @config ||= Config.new
    end

    def configure
      yield config
      config
    end

    def logger
      config.logger || (defined?(::Rails) && ::Rails.respond_to?(:logger) && ::Rails.logger) || default_logger
    end

    # The identity for this process, resolved once and logged once.
    def identity
      @identity || LOCK.synchronize do
        @identity ||= begin
          id = Identity.resolve(rails_env: rails_env)
          logger.public_send(id.level || :info, "cronmonitor: #{id.reason}")
          id
        end
      end
    end

    def enabled?
      identity.enabled?
    end

    # Test seam: a transport (anything with #deliver(path, body)) used whatever
    # the identity says.
    attr_accessor :transport_override

    # The process's transport, or nil when the gem is off. Never raises.
    def transport
      return @transport_override if @transport_override
      return nil unless enabled?

      @transport || LOCK.synchronize do
        @transport ||= begin
          t = Transport.new(url: config.url || identity.url, secret: identity.secret, logger: logger)
          at_exit { t.flush(5) }
          t
        end
      end
    rescue StandardError => e
      logger.error("cronmonitor: could not start the transport: #{e.class}: #{e.message}")
      nil
    end

    # "cluster/namespace/source/key"
    def check_key(source, job_key)
      id = identity
      "#{id.cluster}/#{id.namespace || "unknown"}/#{source}/#{job_key}"
    end

    # Test seam: forget the resolved identity, transport and config.
    def reset!
      @transport&.stop
      @transport = nil
      @transport_override = nil
      @identity = nil
      @config = nil
    end

    private

    def rails_env
      return ::Rails.env.to_s if defined?(::Rails) && ::Rails.respond_to?(:env) && ::Rails.env

      nil
    end

    def default_logger
      @default_logger ||= defined?(::Logger) ? ::Logger.new($stderr, progname: "atto_cronmonitor") : StderrLogger.new
    end
  end
end
require "atto_cronmonitor/syncer"
require "atto_cronmonitor/railtie" if defined?(Rails::Railtie)
