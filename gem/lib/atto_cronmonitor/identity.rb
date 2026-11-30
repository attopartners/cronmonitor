# frozen_string_literal: true

require "uri"

module AttoCronmonitor
  # Where this process's checks live, and whether the gem is on at all
  # (spec §4.1, §4.2).
  #
  # - The namespace comes from ATTO_NAMESPACE, set by the atto-app chart from
  #   the downward API. CRONMONITOR_APP is an optional override for pods
  #   outside the chart; if both are set and differ, the gem disables itself.
  # - If neither is set, the gem disables itself with one warning. It never guesses.
  # - "Production only" is enforced by where the secret lives: the gem is on
  #   only with CRONMONITOR_SECRET set, and is hard-off in development and test.
  class Identity
    DEFAULT_CLUSTER = "attopartners"
    DEFAULT_URL = "https://cron.atto.dev"
    OFF_ENVIRONMENTS = %w[development test].freeze
    NAME = /\A[a-z0-9]([a-z0-9._-]{0,251}[a-z0-9])?\z/i.freeze

    attr_reader :cluster, :namespace, :secret, :url, :reason, :level

    def self.resolve(env: ENV, rails_env: nil)
      new(env, rails_env)
    end

    def initialize(env, rails_env)
      @cluster = present(env["CRONMONITOR_CLUSTER"]) || DEFAULT_CLUSTER
      @secret = present(env["CRONMONITOR_SECRET"])
      @url = (present(env["CRONMONITOR_URL"]) || DEFAULT_URL).chomp("/")
      @namespace = nil
      @enabled = false
      decide(env, rails_env || present(env["RAILS_ENV"]) || present(env["RACK_ENV"]))
    end

    def enabled?
      @enabled
    end

    private

    def decide(env, rails_env)
      atto_ns = present(env["ATTO_NAMESPACE"])
      app = present(env["CRONMONITOR_APP"])

      return off(:info, "disabled in the #{rails_env} environment") if OFF_ENVIRONMENTS.include?(rails_env.to_s)
      return off(:info, "CRONMONITOR_SECRET is not set") if @secret.nil?
      return off(:error, "CRONMONITOR_URL #{@url.inspect} is not an http(s) URL") unless valid_url?(@url)

      if atto_ns && app && atto_ns != app
        return off(:error, "CRONMONITOR_APP (#{app}) differs from ATTO_NAMESPACE (#{atto_ns}); refusing to report as either")
      end

      namespace = atto_ns || app
      return off(:warn, "neither ATTO_NAMESPACE nor CRONMONITOR_APP is set, so this release can't be identified") if namespace.nil?
      return off(:error, "namespace #{namespace.inspect} is not a valid name") unless NAME.match?(namespace)
      return off(:error, "cluster #{@cluster.inspect} is not a valid name") unless NAME.match?(@cluster)

      @namespace = namespace
      @enabled = true
      @level = :info
      @reason = "reporting as #{@cluster}/#{@namespace} to #{@url}"
    end

    def off(level, reason)
      @enabled = false
      @level = level
      @reason = reason
      nil
    end

    def valid_url?(url)
      uri = URI.parse(url)
      %w[http https].include?(uri.scheme) && !uri.host.to_s.empty?
    rescue URI::Error
      false
    end

    def present(value)
      value.nil? || value.strip.empty? ? nil : value.strip
    end
  end
end
