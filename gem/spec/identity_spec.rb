# frozen_string_literal: true

require "spec_helper"

RSpec.describe AttoCronmonitor::Identity do
  def resolve(env, rails_env: "production")
    described_class.resolve(env: env, rails_env: rails_env)
  end

  let(:base) { { "CRONMONITOR_SECRET" => "s3cret" } }

  it "identity: namespace from ATTO_NAMESPACE, cluster defaulting to attopartners" do
    id = resolve(base.merge("ATTO_NAMESPACE" => "example-app"))
    expect(id).to be_enabled
    expect([id.cluster, id.namespace, id.url]).to eq(["attopartners", "example-app", "https://cron.atto.dev"])
  end

  it "identity: CRONMONITOR_CLUSTER and CRONMONITOR_APP are honoured" do
    id = resolve(base.merge("CRONMONITOR_APP" => "rds-backup", "CRONMONITOR_CLUSTER" => "other-cluster"))
    expect([id.cluster, id.namespace]).to eq(%w[other-cluster rds-backup])
  end

  it "identity: mismatch disables" do
    id = resolve(base.merge("ATTO_NAMESPACE" => "example-app", "CRONMONITOR_APP" => "another-app"))
    expect(id).not_to be_enabled
    expect(id.level).to eq(:error)
    expect(id.reason).to include("differs from ATTO_NAMESPACE")
  end

  it "identity: the same value in both is fine" do
    expect(resolve(base.merge("ATTO_NAMESPACE" => "example-app", "CRONMONITOR_APP" => "example-app"))).to be_enabled
  end

  it "identity: nothing set disables with one warning" do
    logger, io = capture_logger
    AttoCronmonitor.configure { |c| c.logger = logger }
    as_production
    stub_const("ENV", base)
    expect(AttoCronmonitor.enabled?).to be(false)
    expect(AttoCronmonitor.enabled?).to be(false)
    expect(AttoCronmonitor.transport).to be_nil
    lines = io.string.lines
    expect(lines.size).to eq(1)
    expect(lines.first).to start_with("WARN cronmonitor: neither ATTO_NAMESPACE nor CRONMONITOR_APP is set")
  end

  it "enabled: off in test env" do
    env = base.merge("ATTO_NAMESPACE" => "example-app")
    expect(resolve(env, rails_env: "test")).not_to be_enabled
    expect(resolve(env, rails_env: "development")).not_to be_enabled
    expect(resolve(env.merge("RAILS_ENV" => "test"), rails_env: nil)).not_to be_enabled
    expect(resolve(env, rails_env: "production")).to be_enabled
    # Staging releases may run RAILS_ENV=production: only the secret decides.
    expect(resolve(env, rails_env: "staging")).to be_enabled
  end

  it "enabled: off without the secret" do
    id = resolve({ "ATTO_NAMESPACE" => "example-app" })
    expect(id).not_to be_enabled
    expect(id.reason).to include("CRONMONITOR_SECRET")
  end

  it "identity: a malformed CRONMONITOR_URL disables with an error" do
    ["not a url", "ftp://cron.atto.dev", "https://"].each do |url|
      id = resolve(base.merge("ATTO_NAMESPACE" => "example-app", "CRONMONITOR_URL" => url))
      expect(id).not_to be_enabled
      expect(id.level).to eq(:error)
    end
    expect(resolve(base.merge("ATTO_NAMESPACE" => "example-app", "CRONMONITOR_URL" => "http://localhost:8787/"))).to be_enabled
  end

  it "transport: AttoCronmonitor.transport never raises" do
    logger, io = capture_logger
    AttoCronmonitor.configure { |c| c.logger = logger }
    as_production
    stub_const("ENV", base.merge("ATTO_NAMESPACE" => "example-app", "CRONMONITOR_URL" => "http://bad host"))
    expect { expect(AttoCronmonitor.transport).to be_nil }.not_to raise_error
    # Even if Transport.new itself fails, the caller gets nil and a log line.
    AttoCronmonitor.reset!
    AttoCronmonitor.configure { |c| c.logger = logger }
    stub_const("ENV", base.merge("ATTO_NAMESPACE" => "example-app"))
    allow(AttoCronmonitor::Transport).to receive(:new).and_raise(URI::InvalidURIError, "boom")
    expect(AttoCronmonitor.transport).to be_nil
    expect(io.string).to include("could not start the transport")
  end

  it "identity: an invalid namespace disables" do
    expect(resolve(base.merge("CRONMONITOR_APP" => "a b/c"))).not_to be_enabled
  end
end

RSpec.describe AttoCronmonitor::Config do
  it "config: job thresholds and ignores" do
    AttoCronmonitor.configure do |c|
      c.job "send_digest", grace: 1800, max_runtime: 7200
      c.ignore "clear_finished", "other"
    end
    s = AttoCronmonitor.config.settings_for("send_digest")
    expect([s.grace_seconds, s.max_runtime_seconds]).to eq([1800, 7200])
    expect(AttoCronmonitor.config.settings_for("x").grace_seconds).to be_nil
    expect(AttoCronmonitor.config).to be_ignored("other")
    expect { AttoCronmonitor.config.job "bad", grace: 0 }.to raise_error(ArgumentError)
  end
end
