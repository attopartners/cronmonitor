# frozen_string_literal: true

module AttoCronmonitor
  # Per-job settings from the app's initializer (spec §9.1):
  #
  #   AttoCronmonitor.configure do |c|
  #     c.job "send_digest", grace: 30.minutes, max_runtime: 2.hours
  #     c.ignore "clear_solid_queue_finished_jobs"
  #   end
  class Config
    JobSettings = Struct.new(:grace_seconds, :max_runtime_seconds)

    attr_accessor :url, :logger

    def initialize
      @jobs = {}
      @ignored = []
      @url = nil
      @logger = nil
    end

    # Thresholds for one job key. Durations (ActiveSupport) and integers are both accepted.
    def job(key, grace: nil, max_runtime: nil)
      @jobs[key.to_s] = JobSettings.new(seconds(grace), seconds(max_runtime))
    end

    def ignore(*keys)
      @ignored.concat(keys.flatten.map(&:to_s))
    end

    def ignored?(key)
      @ignored.include?(key.to_s)
    end

    def settings_for(key)
      @jobs[key.to_s] || JobSettings.new(nil, nil)
    end

    private

    def seconds(value)
      return nil if value.nil?

      int = value.to_i
      raise ArgumentError, "expected a positive duration, got #{value.inspect}" if int <= 0

      int
    end
  end
end
