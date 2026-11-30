# frozen_string_literal: true

module AttoCronmonitor
  # Installs the hooks once the app (and its schedulers) have loaded.
  class Railtie < ::Rails::Railtie
    config.after_initialize { AttoCronmonitor::Setup.install! }
  end
end
