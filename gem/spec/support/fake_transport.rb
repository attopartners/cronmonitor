# frozen_string_literal: true

# Collects what the gem would send, for reporting specs.
class FakeTransport
  attr_reader :deliveries

  def initialize
    @deliveries = []
  end

  def deliver(path, body)
    @deliveries << [path, JSON.parse(JSON.generate(body))]
    true
  end

  def pings
    @deliveries.select { |p, _| p == "/api/v1/ping" }.map(&:last)
  end

  def events
    pings.map { |p| p["event"] }
  end
end

# A queue adapter that "pushes" by recording, and sets provider_job_id the
# way Sidekiq's adapter does on a real push.
class RecordingAdapter
  attr_reader :enqueued

  def initialize
    @enqueued = []
  end

  def enqueue(job)
    job.provider_job_id = "jid-#{@enqueued.size + 2}"
    @enqueued << job
    job
  end

  def enqueue_at(job, _timestamp)
    enqueue(job)
  end

  def enqueue_after_transaction_commit?
    false
  end
end

class FailingAdapter < RecordingAdapter
  def enqueue(_job)
    raise IOError, "Redis is down"
  end
end
