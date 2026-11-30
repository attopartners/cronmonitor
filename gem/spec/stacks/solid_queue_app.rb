# frozen_string_literal: true

# A minimal Rails app with Solid Queue on SQLite, for the sq_old and sq_new legs.
require "rails"
require "active_record/railtie"
require "active_job/railtie"
require "solid_queue"
require "tmpdir"

SQ_ROOT = Dir.mktmpdir("cronmonitor-sq")
ENV["DATABASE_URL"] = "sqlite3:#{File.join(SQ_ROOT, "queue.sqlite3")}"

class SolidQueueSpecApp < Rails::Application
  config.eager_load = false
  config.logger = Logger.new(nil)
  config.active_job.queue_adapter = :solid_queue
  config.root = SQ_ROOT
  config.secret_key_base = "x" * 64
end

SolidQueueSpecApp.initialize!
ActiveRecord::Base.logger = nil
ActiveRecord::Schema.verbose = false
load File.join(Gem.loaded_specs["solid_queue"].full_gem_path, "lib/generators/solid_queue/install/templates/db/queue_schema.rb")
ActiveJob::Base.queue_adapter = :solid_queue
ActiveJob::Base.logger = Logger.new(nil)

class SqTaggedJob < ActiveJob::Base
  def perform(*); end
end

class SqRetryingJob < ActiveJob::Base
  retry_on RuntimeError, wait: 0, attempts: 3
  def perform(*)
    raise "boom"
  end
end

class SqUnhandledJob < ActiveJob::Base
  def perform(*)
    raise IOError, "unhandled"
  end
end

module SolidQueueApp
  module_function

  def reset!
    [SolidQueue::RecurringExecution, SolidQueue::RecurringTask, SolidQueue::ReadyExecution,
     SolidQueue::ScheduledExecution, SolidQueue::FailedExecution, SolidQueue::ClaimedExecution, SolidQueue::Job].each(&:delete_all)
  end
end
