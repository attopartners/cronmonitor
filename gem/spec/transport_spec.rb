# frozen_string_literal: true

require "spec_helper"

RSpec.describe AttoCronmonitor::Transport do
  let(:logger) { capture_logger.first }

  def transport(url, **opts)
    described_class.new(url: url, secret: "s3cret", logger: logger, backoff: [0.01], **opts)
  end

  def ping(n = 1)
    { "check" => "attopartners/example-app/sidekiq_cron/send_digest", "event" => "start",
      "attempt_id" => "attempt-#{n}", "at" => "2026-12-01T07:00:00Z" }
  end

  it "transport: posts JSON with the bearer secret" do
    server = StubServer.new
    t = transport(server.url)
    t.deliver("/api/v1/ping", ping)
    expect(t.flush(5)).to be(true)
    req = server.wait_for(1).first
    expect([req.method, req.path]).to eq(["POST", "/api/v1/ping"])
    expect(req.headers["authorization"]).to eq("Bearer s3cret")
    expect(req.headers["content-type"]).to eq("application/json")
    expect(req.json).to eq(ping)
  ensure
    t&.stop
    server&.close
  end

  it "transport: worker down never raises" do
    # A port nothing listens on: every connection is refused.
    port = TCPServer.new("127.0.0.1", 0).tap(&:close).addr[1] rescue 1
    # max_age 0: give up on the first failure, so the test needn't wait out a backoff.
    t = transport("http://127.0.0.1:#{port}", open_timeout: 0.2, read_timeout: 0.2, max_age: 0)
    expect { 3.times { |i| t.deliver("/api/v1/ping", ping(i)) } }.not_to raise_error
    expect { t.flush(5) }.not_to raise_error
    expect(t.failed).to eq(3)
    expect(t.sent).to eq(0)
    # An unresolvable host and a garbage body are swallowed too.
    bad = transport("http://cronmonitor.invalid", open_timeout: 0.2, read_timeout: 0.2, max_age: 0)
    expect(bad.deliver("/api/v1/ping", "x" => Float::NAN)).to be(false)
    expect { bad.deliver("/api/v1/ping", ping); bad.flush(3) }.not_to raise_error
  ensure
    t&.stop
    bad&.stop
  end

  it "transport: queue overflow drops oldest" do
    t = transport("http://127.0.0.1:1", capacity: 1000, autostart: false)
    1005.times { |i| t.deliver("/api/v1/ping", ping(i)) }
    expect(t.size).to eq(1000)
    expect(t.dropped).to eq(5)
    expect(t.pending.first["attempt_id"]).to eq("attempt-5")
    expect(t.pending.last["attempt_id"]).to eq("attempt-1004")
  end

  it "transport: retry reuses attempt_id" do
    server = StubServer.new(statuses: [503, 500, 200])
    t = transport(server.url)
    t.deliver("/api/v1/ping", ping(7))
    t.flush(5)
    reqs = server.wait_for(3)
    expect(reqs.size).to eq(3)
    expect(reqs.map { |r| r.json["attempt_id"] }.uniq).to eq(["attempt-7"])
    expect(reqs.map(&:body).uniq.size).to eq(1)
    expect(t.sent).to eq(1)
  ensure
    t&.stop
    server&.close
  end

  it "transport: a 4xx (other than 429) is not retried" do
    server = StubServer.new(statuses: [400])
    t = transport(server.url)
    t.deliver("/api/v1/ping", ping)
    t.flush(5)
    expect(server.wait_for(2, timeout: 0.5).size).to eq(1)
  ensure
    t&.stop
    server&.close
  end

  it "transport: restart after fork" do
    skip "fork unavailable" unless Process.respond_to?(:fork)
    # Block the parent's sender on a slow server, with a second event queued
    # behind it, then fork while the sender thread is running.
    gate = Queue.new
    slow = StubServer.new(statuses: [200], before_reply: -> { gate.pop })
    t = transport(slow.url)
    t.deliver("/api/v1/ping", ping(1))
    slow.wait_for(1) # the sender is now inside a POST
    t.deliver("/api/v1/ping", ping(2)) # queued in the parent, behind it

    child_server = StubServer.new
    reader, writer = IO.pipe
    pid = fork do
      reader.close
      # The child inherited the queue and a sender thread that no longer exists.
      t.instance_variable_set(:@base, URI(child_server.url))
      t.deliver("/api/v1/ping", ping(3))
      ok = t.flush(5)
      writer.write(ok ? "ok" : "timeout")
      writer.close
      exit!(0)
    end
    writer.close
    Process.wait(pid)
    expect(reader.read).to eq("ok")
    # The child sent only its own event: not the parent's in-flight or queued ones.
    expect(child_server.wait_for(1).map { |r| r.json["attempt_id"] }).to eq(["attempt-3"])
    sleep 0.2
    expect(child_server.all.size).to eq(1)

    # The parent's sender carries on with its own queue.
    gate << :go
    gate << :go
    t.flush(5)
    expect(slow.wait_for(2).map { |r| r.json["attempt_id"] }).to eq(%w[attempt-1 attempt-2])
  ensure
    t&.stop
    slow&.close
    child_server&.close
  end

  it "transport: a full queue logs once per burst" do
    logger, io = capture_logger
    t = described_class.new(url: "http://127.0.0.1:1", secret: "s", logger: logger, capacity: 10, autostart: false)
    30.times { |i| t.deliver("/api/v1/ping", ping(i)) }
    expect(io.string.lines.grep(/queue full/).size).to eq(1)
  end

  it "transport: repeated 4xx warns once" do
    logger, io = capture_logger
    server = StubServer.new(statuses: [400])
    t = described_class.new(url: server.url, secret: "s", logger: logger, backoff: [0.01])
    3.times { |i| t.deliver("/api/v1/ping", ping(i)) }
    t.flush(5)
    expect(io.string.lines.grep(/refused \(400\)/).size).to eq(1)
  ensure
    t&.stop
    server&.close
  end

  it "transport: a restarted sender runs after stop" do
    server = StubServer.new
    t = transport(server.url)
    t.stop
    t.deliver("/api/v1/ping", ping(1))
    expect(t.flush(5)).to be(true)
    expect(server.wait_for(1).size).to eq(1)
  ensure
    t&.stop
    server&.close
  end

  # A fake monotonic clock the sender reads; the test moves it on.
  class FakeClock
    def initialize
      @t = 1_000.0
      @lock = Mutex.new
    end

    def call
      @lock.synchronize { @t }
    end

    def advance(seconds)
      @lock.synchronize { @t += seconds }
    end
  end

  # A server that answers 503 until it's switched on.
  def outage_server
    up = [false]
    server = StubServer.new(statuses: [200], before_reply: nil)
    server.define_singleton_method(:up!) { up[0] = true }
    server.instance_variable_set(:@up, up)
    def server.status_for_next
      @up[0] ? 200 : 503
    end
    server
  end

  def wait_until(timeout = 5)
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + timeout
    sleep 0.01 until yield || Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
  end

  it "transport: an event retried after a 5-minute outage is delivered" do
    clock = FakeClock.new
    server = outage_server
    t = described_class.new(url: server.url, secret: "s", logger: logger, clock: clock, poll: 0.01)
    t.deliver("/api/v1/ping", ping(42))
    wait_until { server.all.size >= 1 }
    # Down for 5 minutes: retried on the backoff schedule (30 s, 1, 2 min ...), never given up.
    [30, 60, 120].each do |step|
      clock.advance(step)
      t.wake
      n = server.all.size
      wait_until { server.all.size > n }
    end
    expect(t.failed).to eq(0)
    expect(t.size).to eq(1)
    # Newer events aren't held up behind the waiting one.
    t.deliver("/api/v1/ping", ping(43))
    n = server.all.size
    wait_until { server.all.size > n }
    server.up!
    clock.advance(300)
    t.wake
    wait_until { t.size.zero? && t.sent >= 2 }
    expect(t.sent).to eq(2)
    ids = server.all.map { |r| r.json["attempt_id"] }
    expect(ids.uniq).to contain_exactly("attempt-42", "attempt-43")
    expect(ids.count("attempt-42")).to be >= 4 # the first try and every retry: one body, one attempt
  ensure
    t&.stop
    server&.close
  end

  it "transport: an event still failing 60 minutes after it was queued is dropped" do
    clock = FakeClock.new
    server = outage_server
    t = described_class.new(url: server.url, secret: "s", logger: logger, clock: clock, poll: 0.01)
    t.deliver("/api/v1/ping", ping(1))
    wait_until { server.all.size >= 1 }
    13.times do
      clock.advance(600)
      t.wake
      n = server.all.size
      wait_until(2) { server.all.size > n || t.failed.positive? }
      break if t.failed.positive?
    end
    expect(t.failed).to eq(1)
    expect(t.size).to eq(0)
  ensure
    t&.stop
    server&.close
  end
end
