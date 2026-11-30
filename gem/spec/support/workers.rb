# frozen_string_literal: true

# Plain Sidekiq workers shared by the reporting and wire-contract specs.
if defined?(Sidekiq)
  class PlainFailingWorker
    include Sidekiq::Worker
    def perform(*)
      raise IOError, "worker boom"
    end
  end

  class PlainOkWorker
    include Sidekiq::Worker
    def perform(*); end
  end
end
