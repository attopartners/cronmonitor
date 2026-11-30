# frozen_string_literal: true

require "socket"
require "json"

# A tiny HTTP/1.1 server for transport specs: records each request and answers
# with the next status from `statuses` (the last one repeats). No dependencies,
# so it runs on every Appraisal leg from Ruby 2.7 up.
class StubServer
  Request = Struct.new(:method, :path, :headers, :body) do
    def json
      JSON.parse(body)
    end
  end

  attr_reader :requests, :port

  def initialize(statuses: [200], before_reply: nil)
    @statuses = statuses.dup
    @before_reply = before_reply
    @requests = Queue.new
    @server = TCPServer.new("127.0.0.1", 0)
    @port = @server.addr[1]
    @thread = Thread.new { serve }
  end

  def url
    "http://127.0.0.1:#{@port}"
  end

  def all
    out = []
    out << @requests.pop until @requests.empty?
    out.each { |r| @requests << r }
    out
  end

  # Wait until `n` requests have arrived (or timeout).
  def wait_for(n, timeout: 5)
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + timeout
    sleep 0.01 while @requests.size < n && Process.clock_gettime(Process::CLOCK_MONOTONIC) < deadline
    all
  end

  def close
    @thread.kill
    @server.close
  rescue StandardError
    nil
  end

  private

  def serve
    loop do
      client = @server.accept
      Thread.new(client) { |c| handle(c) }
    end
  rescue IOError, Errno::EBADF
    nil
  end

  def handle(client)
    request_line = client.gets or return
    method, path, = request_line.split(" ")
    headers = {}
    while (line = client.gets) && line != "\r\n"
      k, v = line.split(":", 2)
      headers[k.strip.downcase] = v.strip
    end
    body = client.read(headers.fetch("content-length", "0").to_i)
    @requests << Request.new(method, path, headers, body)
    @before_reply&.call
    status = respond_to?(:status_for_next) ? status_for_next : (@statuses.size > 1 ? @statuses.shift : @statuses.first)
    client.write("HTTP/1.1 #{status} X\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
  ensure
    client&.close
  end
end
