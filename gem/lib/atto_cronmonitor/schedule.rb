# frozen_string_literal: true

require "time"
require "timeout"

module AttoCronmonitor
  # Turns a scheduler's schedule into the sync payload's schedule fields
  # (spec §6.1, §7.2, §7.3), using Fugit, the library the schedulers use.
  module Schedule
    MANUAL_HORIZON = 366 * 86_400
    NEXT_RUNS = 5

    module_function

    # Parse a cron (or Fugit "cronish") string. nil if Fugit can't, or gives
    # something other than a cron (one-shot times, durations).
    def parse_cron(text)
      return nil unless defined?(::Fugit)

      text = text.to_s
      # parse_cronish (Fugit 1.4+) takes cron and natural language ("every
      # weekday at 9am"); older Fugit has the two separately.
      cron =
        if ::Fugit.respond_to?(:parse_cronish)
          ::Fugit.parse_cronish(text)
        else
          ::Fugit.parse_cron(text) || (::Fugit.respond_to?(:parse_nat) ? ::Fugit.parse_nat(text) : nil)
        end
      cron.is_a?(::Fugit::Cron) ? cron : nil
    rescue StandardError
      nil
    end

    # Fields for a cron schedule. `cron` is a Fugit::Cron or nil (unparseable or
    # impossible, such as 31 February, which is manual-only). `zone` overrides
    # the cron's own zone (Solid Queue's default time zone).
    MAX_TEXT = 200 # the worker refuses longer schedule fields

    def cron_fields(text, cron, now: Time.now.utc, zone: nil)
      label = text.to_s.strip[0, MAX_TEXT]
      return manual(label, zone) if cron.nil? || impossible?(cron)

      runs = next_runs(cron, now, NEXT_RUNS)
      return manual(label, zone || zone_of(cron)) if runs.empty? || runs.first - now > MANUAL_HORIZON

      gaps = runs.each_cons(2).map { |a, b| (b - a).round }
      {
        "schedule_kind" => "cron",
        "schedule" => cron_string(cron),
        "time_zone" => zone || zone_of(cron),
        "schedule_label" => label,
        "interval_seconds" => gaps.min,
        "next_due_at" => iso(runs.first),
      }
    end

    # Fields for an every/interval schedule (Rufus counts from process start).
    def interval_fields(text, seconds)
      {
        "schedule_kind" => "interval",
        "schedule" => seconds.to_s,
        "time_zone" => "UTC",
        "schedule_label" => "every #{text}",
        "interval_seconds" => seconds,
        "next_due_at" => nil,
      }
    end

    def manual(label, zone)
      label = label.to_s[0, MAX_TEXT]
      {
        "schedule_kind" => "manual",
        "schedule" => label,
        "time_zone" => zone || "UTC",
        "schedule_label" => label,
        "interval_seconds" => nil,
        "next_due_at" => nil,
      }
    end

    # The scheduled slot a poll at `time` is firing: the latest occurrence at or
    # before it, or with `strict`, strictly before it, as sidekiq-cron's own
    # `last_time` (Fugit's previous_time) computes the slot it records.
    def previous_occurrence(cron, time, strict: false)
      t = Time.at(time.to_i).utc # whole seconds
      return t if !strict && cron.respond_to?(:match?) && cron.match?(t)

      return nil if impossible?(cron)

      Timeout.timeout(2) { to_utc(cron.previous_time(t)) }
    rescue StandardError, Timeout::Error
      nil
    end

    def next_occurrence(cron, after)
      return nil if impossible?(cron)

      # Old Fugit (1.1.x) searches forever for a date that never comes; the
      # check above catches the known shapes, and this bounds anything else.
      Timeout.timeout(2) { to_utc(cron.next_time(after)) }
    rescue StandardError, Timeout::Error
      nil
    end

    DAYS_IN_MONTH = [nil, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31].freeze

    # A day-of-month list that no listed month has (31 February), with no
    # day-of-week to fall back on: the cron never fires.
    def impossible?(cron)
      days = cron.respond_to?(:monthdays) ? cron.monthdays : nil
      weekdays = cron.respond_to?(:weekdays) ? cron.weekdays : nil
      return false if days.nil? || days.empty? || !(weekdays.nil? || weekdays.empty?)

      positive = days.select { |d| d.is_a?(Integer) && d.positive? }
      return false if positive.size < days.size # "last day" (-1) forms always fire

      months = cron.respond_to?(:months) && cron.months ? cron.months : (1..12).to_a
      months.none? { |m| positive.any? { |d| d <= DAYS_IN_MONTH[m].to_i } }
    rescue StandardError
      false
    end

    def next_runs(cron, from, count)
      runs = []
      t = from
      count.times do
        nxt = next_occurrence(cron, t)
        break if nxt.nil? || nxt - from > MANUAL_HORIZON

        runs << nxt
        t = nxt
      end
      runs
    end

    # "0 7 * * *" without the zone: the zone travels in time_zone.
    def cron_string(cron)
      fields = cron.to_cron_s.split
      fields.pop if fields.size > 5 && fields.last =~ %r{[A-Za-z]}
      fields.join(" ")
    end

    def zone_of(cron)
      tz = cron.respond_to?(:timezone) ? cron.timezone : nil
      name = tz.respond_to?(:name) ? tz.name : nil
      name || iana_zone(ENV["TZ"]) || "UTC"
    end

    # An IANA zone name or nil: TZ can be ":/etc/localtime" or a POSIX rule,
    # which the worker refuses.
    def iana_zone(value)
      z = value.to_s.strip
      return nil unless z.match?(%r{\A(?:[A-Za-z][A-Za-z0-9_+\-]*(?:/[A-Za-z0-9_+\-]+)+|UTC|GMT|Etc/[A-Za-z0-9+\-]+)\z})
      return z unless defined?(::EtOrbi) && ::EtOrbi.respond_to?(:get_tzone)

      ::EtOrbi.get_tzone(z) ? z : nil
    rescue StandardError
      nil
    end

    def to_utc(t)
      return nil if t.nil?

      t = t.to_t if t.respond_to?(:to_t)
      t.utc
    end

    def iso(t)
      t.nil? ? nil : to_utc(t).iso8601
    end

    # Rufus/Fugit duration ("1h30m", "90s", "15m") in seconds, or nil.
    def duration_seconds(text)
      return text.to_i if text.is_a?(Numeric)
      return nil unless defined?(::Fugit::Duration)

      d = ::Fugit::Duration.parse(text.to_s)
      d ? d.to_sec.to_i : nil
    rescue StandardError
      nil
    end
  end
end
