# frozen_string_literal: true

require "stringio"
require "atto_cronmonitor"
Dir[File.join(__dir__, "support", "**", "*.rb")].sort.each { |f| require f }

RSpec.configure do |config|
  config.disable_monkey_patching!
  config.order = :random
  config.before { AttoCronmonitor.config.logger = Logger.new(nil) }
  config.after { AttoCronmonitor.reset! }
end

# A logger whose output the spec can read.
def capture_logger
  io = StringIO.new
  logger = Logger.new(io)
  logger.formatter = proc { |sev, _t, _p, msg| "#{sev} #{msg}\n" }
  [logger, io]
end

# Rails.env is "development" in Rails legs; make the gem see production.
def as_production
  allow(AttoCronmonitor).to receive(:rails_env).and_return("production")
end
