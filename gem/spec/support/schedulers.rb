# frozen_string_literal: true

# Loads whichever scheduler stack the current Appraisal leg bundles, and tags
# specs so each runs only where its scheduler is present:
#
#   :sidekiq            any Sidekiq leg (needs REDIS_URL)
#   :sidekiq_cron       cron_old, cron_new
#   :sidekiq_scheduler  scheduler_old, scheduler_new
#   :solid_queue        sq_old, sq_new
#   :active_job         every leg with ActiveJob
module SpecStack
  module_function

  def bundled?(name)
    Gem.loaded_specs.key?(name)
  end

  def redis_url
    ENV.fetch("REDIS_URL", "redis://127.0.0.1:6379/15")
  end
end

if SpecStack.bundled?("activejob") || SpecStack.bundled?("rails")
  require "active_job"
  require "active_job/base"
  ActiveJob::Base.logger = Logger.new(nil)
end

if SpecStack.bundled?("sidekiq")
  require "sidekiq"
  require "sidekiq/api"
  if Sidekiq.respond_to?(:default_configuration)
    Sidekiq.default_configuration.redis = { url: SpecStack.redis_url }
    Sidekiq.default_configuration.logger = Logger.new(nil)
  else
    Sidekiq.configure_client { |c| c.redis = { url: SpecStack.redis_url } }
    Sidekiq.configure_server { |c| c.redis = { url: SpecStack.redis_url } }
    Sidekiq.logger = Logger.new(nil)
  end
  if defined?(ActiveJob)
    # Sidekiq 7 ships the ActiveJob adapter itself, in sidekiq/rails.
    require "sidekiq/rails" if Gem::Version.new(Sidekiq::VERSION) >= Gem::Version.new("7.0")
    ActiveJob::Base.queue_adapter = :sidekiq
  end
end

require "fugit" if SpecStack.bundled?("fugit")
require "sidekiq-cron" if SpecStack.bundled?("sidekiq-cron")
require "sidekiq-scheduler" if SpecStack.bundled?("sidekiq-scheduler")

require_relative "../stacks/solid_queue_app" if SpecStack.bundled?("solid_queue")

RSpec.configure do |config|
  config.filter_run_excluding(sidekiq: true) unless SpecStack.bundled?("sidekiq")
  config.filter_run_excluding(sidekiq_cron: true) unless SpecStack.bundled?("sidekiq-cron")
  config.filter_run_excluding(sidekiq_scheduler: true) unless SpecStack.bundled?("sidekiq-scheduler")
  config.filter_run_excluding(solid_queue: true) unless SpecStack.bundled?("solid_queue")
  config.filter_run_excluding(active_job: true) unless defined?(ActiveJob)

  config.before(:each, :sidekiq) do
    Sidekiq.redis { |r| r.flushdb }
  end
end
