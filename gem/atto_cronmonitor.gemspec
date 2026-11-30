# frozen_string_literal: true

require_relative "lib/atto_cronmonitor/version"

Gem::Specification.new do |s|
  s.name = "atto_cronmonitor"
  s.version = AttoCronmonitor::VERSION
  s.summary = "Reports scheduled-job runs to cronmonitor (cron.atto.dev)"
  s.description = "Discovers sidekiq-cron, sidekiq-scheduler and Solid Queue schedules, " \
                  "registers them with cronmonitor, and reports start, success and failure of each scheduled run."
  s.authors = ["Atto Partners"]
  s.license = "MIT"
  s.homepage = "https://github.com/attopartners/cronmonitor"
  s.files = Dir["lib/**/*.rb"]
  s.require_paths = ["lib"]
  # Ruby 2.7 / Rails 5.2 / Sidekiq 5.2 is the oldest runtime in use (spec §2).
  s.required_ruby_version = ">= 2.7"
  # No runtime dependencies (spec §9.5): Net::HTTP and JSON come from the
  # standard library, and Fugit comes with every scheduler the gem hooks.
end
