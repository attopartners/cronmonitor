# frozen_string_literal: true

require "json"
require "net/http"
require "uri"

module AttoCronmonitor
  # Delivery to the worker, off the job's thread (spec §9.5).
  #
  # - A bounded in-memory queue (1,000 by default). When full, the oldest
  #   event is dropped and counted.
  # - One sender thread, started lazily on the first event and restarted after
  #   fork (Puma workers, Sidekiq Enterprise), since threads don't survive a
  #   fork. The child drops the events it inherited: the parent still sends them.
  # - Net::HTTP with 2 s connect and 5 s read timeouts.
  # - A send that fails with a network error, a 5xx or a 429 goes back in the
  #   queue with a not-before time, backing off 30 s, 1, 2, 5 and 10 minutes,
  #   then every 10 minutes, for up to 60 minutes from when it was first
  #   queued; then it is dropped and counted. A retry resends the same body,
  #   so it reuses the event's attempt_id and the worker treats it as the same
  #   delivery. Waiting events don't hold up newer ones: the sender takes the
  #   oldest event that is due.
  #
  #   This widens the spec's "3 retries": one lost `success` or final
  #   `failure` after a delivered `start` would leave the attempt running,
  #   and `stuck` would open with nothing to close it.
  # - A 4xx other than 429 won't get better, so it isn't retried.
  # - At exit, the queue is flushed for up to 5 s.
  # - Nothing here raises into the caller.
  class Transport
    Event = Struct.new(:path, :body, :first_at, :not_before, :failures)

    BACKOFF = [30, 60, 120, 300, 600].freeze
    MAX_AGE = 60 * 60

    # Guards the post-fork reset: two threads in a new child must not both reset.
    FORK_LOCK = Mutex.new

    attr_reader :dropped, :failed, :sent, :refused

    # `clock` (seconds, monotonic) and `poll` are test seams.
    def initialize(url:, secret:, logger: nil, capacity: 1000, backoff: BACKOFF, max_age: MAX_AGE,
                   open_timeout: 2, read_timeout: 5, autostart: true, clock: nil, poll: 1.0)
      @base = URI(url)
      @secret = secret
      @logger = logger
      @capacity = capacity
      @backoff = Array(backoff)
      @max_age = max_age
      @open_timeout = open_timeout
      @read_timeout = read_timeout
      @autostart = autostart
      @clock = clock
      @poll = poll
      @dropped = 0
      @failed = 0
      @sent = 0
      @refused = 0
      reset_for_process
    end

    # Queue one event for POST to `path` (e.g. "/api/v1/ping"). Never raises.
    def deliver(path, body)
      ensure_process
      json = JSON.generate(body)
      now = clock
      @lock.synchronize do
        if @queue.size >= @capacity
          @queue.shift
          @dropped += 1
          unless @drop_logged
            @drop_logged = true
            log(:warn, "cronmonitor: event queue full (#{@capacity}); dropping the oldest events (#{@dropped} so far)")
          end
        elsif @drop_logged && @queue.size < @capacity / 2
          @drop_logged = false
        end
        @queue.push(Event.new(path, json, now, now, 0))
        @ready.signal
      end
      start if @autostart
      true
    rescue StandardError => e
      log(:error, "cronmonitor: could not queue an event: #{e.class}: #{e.message}")
      false
    end

    def size
      @lock.synchronize { @queue.size }
    end

    # Snapshot of queued bodies (parsed), for tests and diagnostics.
    def pending
      @lock.synchronize { @queue.map { |e| JSON.parse(e.body) } }
    end

    # Wait up to `timeout` seconds for the queue to drain. Returns true if it did.
    def flush(timeout = 5)
      ensure_process
      start unless @queue.empty?
      deadline = monotonic + timeout
      @lock.synchronize do
        until @queue.empty? && !@busy
          remaining = deadline - monotonic
          return false if remaining <= 0

          @drained.wait(@lock, [remaining, 0.05].min)
        end
      end
      true
    rescue StandardError => e
      log(:error, "cronmonitor: flush failed: #{e.class}: #{e.message}")
      false
    end

    def start
      ensure_process
      @lock.synchronize do
        return if @thread&.alive?

        @stopping = false
        @thread = Thread.new { run }
        @thread.name = "atto_cronmonitor" if @thread.respond_to?(:name=)
        # A dead sender must never take the process down.
        @thread.report_on_exception = false if @thread.respond_to?(:report_on_exception=)
      end
    end

    def stop
      @lock.synchronize do
        @stopping = true
        @ready.broadcast
      end
      @thread&.join(1)
      @thread = nil
    end

    # Wake the sender (tests advancing a fake clock).
    def wake
      @lock.synchronize { @ready.broadcast }
    end

    private

    def reset_for_process
      @pid = Process.pid
      @lock = Mutex.new
      @ready = ConditionVariable.new
      @drained = ConditionVariable.new
      @queue = []
      @thread = nil
      @busy = false
      @stopping = false
      @drop_logged = false
      @refused_codes = {}
      @gave_up_logged = false
    end

    # After a fork the thread is gone and the mutex may be held by a thread
    # that no longer exists: start over in the child.
    def ensure_process
      return if @pid == Process.pid

      FORK_LOCK.synchronize { reset_for_process if @pid != Process.pid }
    end

    def run
      loop do
        event = next_due
        return if event.nil?

        result = attempt(event)
        @lock.synchronize do
          requeue(event) if result == :retry
          @busy = false
          @drained.broadcast
        end
      end
    rescue StandardError => e
      log(:error, "cronmonitor: sender thread stopped: #{e.class}: #{e.message}")
      @lock.synchronize do
        @busy = false
        @drained.broadcast
      end
    end

    # The oldest event that is due, waiting until one is; nil when stopping.
    def next_due
      @lock.synchronize do
        loop do
          now = clock
          idx = @queue.index { |e| e.not_before <= now }
          if idx
            @busy = true
            return @queue.delete_at(idx)
          end
          return nil if @stopping

          @drained.broadcast
          @ready.wait(@lock, @poll)
        end
      end
    end

    # Back in the queue, in first-queued order (so drop-oldest still drops
    # the oldest), not before the next backoff step; or dropped once too old.
    def requeue(event)
      now = clock
      if now - event.first_at >= @max_age
        @failed += 1
        unless @gave_up_logged
          @gave_up_logged = true
          log(:warn, "cronmonitor: gave up on #{event.path} after #{event.failures} attempts over #{(@max_age / 60.0).round} minutes")
        end
        return
      end
      step = @backoff[[event.failures - 1, @backoff.size - 1].min] || 600
      event.not_before = now + step
      idx = @queue.index { |e| e.first_at > event.first_at } || @queue.size
      @queue.insert(idx, event)
    end

    # :sent, :refused, or :retry.
    def attempt(event)
      code = post(event)
      if code >= 200 && code < 300
        @sent += 1
        @refused_codes.clear
        @gave_up_logged = false
        :sent
      elsif code >= 400 && code < 500 && code != 429
        # Won't get better on retry: log it (once per status until something
        # succeeds again) and move on.
        @refused += 1
        unless @refused_codes[code]
          @refused_codes[code] = true
          log(:warn, "cronmonitor: #{event.path} refused (#{code}); further #{code}s are not logged until a send succeeds")
        end
        :refused
      else
        event.failures += 1
        :retry
      end
    rescue StandardError
      event.failures += 1
      :retry
    end

    def post(event)
      uri = URI.join(@base.to_s + "/", event.path.sub(%r{\A/}, ""))
      http = Net::HTTP.new(uri.host, uri.port)
      http.use_ssl = uri.scheme == "https"
      http.open_timeout = @open_timeout
      http.read_timeout = @read_timeout
      http.write_timeout = @read_timeout if http.respond_to?(:write_timeout=)
      req = Net::HTTP::Post.new(uri.request_uri)
      req["Authorization"] = "Bearer #{@secret}"
      req["Content-Type"] = "application/json"
      req["User-Agent"] = "atto_cronmonitor/#{AttoCronmonitor::VERSION}"
      req.body = event.body
      http.request(req).code.to_i
    end

    def clock
      @clock ? @clock.call : monotonic
    end

    def monotonic
      Process.clock_gettime(Process::CLOCK_MONOTONIC)
    end

    def log(level, message)
      (@logger || AttoCronmonitor.logger).public_send(level, message)
    rescue StandardError
      nil
    end
  end
end
