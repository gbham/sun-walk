import type { DaylightTimeline } from '../planner/walk-planner';

const MINUTE_MS = 60_000;

const LISBON_TIME_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Europe/Lisbon',
});

export function formatClockTime(timestampMs: number): string {
  return LISBON_TIME_FORMATTER.format(new Date(timestampMs));
}

export type DepartureMode = 'leave-now' | 'later-today' | 'preview';

interface TimeScrubberBarProps {
  timeline: DaylightTimeline | null;
  nowTimestampMs: number;
  selectedTimestampMs: number;
  departureMode: DepartureMode;
  onLeaveNow: () => void;
  onScrubTimestamp: (timestampMs: number) => void;
}

function getScrubberBounds(
  timeline: DaylightTimeline,
  nowTimestampMs: number,
): { minMs: number; maxMs: number } | null {
  if (
    timeline.sunriseTimestampMs === null ||
    timeline.sunsetTimestampMs === null
  ) {
    return null;
  }

  if (timeline.phase === 'daylight') {
    const minMs = Math.min(
      Math.floor(nowTimestampMs / MINUTE_MS) * MINUTE_MS,
      timeline.sunsetTimestampMs,
    );
    return { minMs, maxMs: timeline.sunsetTimestampMs };
  }

  return {
    minMs: timeline.sunriseTimestampMs,
    maxMs: timeline.sunsetTimestampMs,
  };
}

export function TimeScrubberBar({
  timeline,
  nowTimestampMs,
  selectedTimestampMs,
  departureMode,
  onLeaveNow,
  onScrubTimestamp,
}: TimeScrubberBarProps) {
  if (!timeline) {
    return null;
  }

  const bounds = getScrubberBounds(timeline, nowTimestampMs);
  if (!bounds) {
    return null;
  }

  const { minMs, maxMs } = bounds;
  const clampedValue = Math.max(minMs, Math.min(maxMs, selectedTimestampMs));
  const isPostSunset = timeline.phase === 'post-sunset';
  const isPreDawn = timeline.phase === 'pre-dawn';
  const isLeaveNow = departureMode === 'leave-now' && !isPostSunset;

  const visibleSamples = timeline.samples.filter(
    (s) => s.timestampMs >= minMs && s.timestampMs <= maxMs,
  );
  const barSamples =
    visibleSamples.length >= 2 ? visibleSamples : timeline.samples;

  const modeCaption = isPostSunset
    ? 'Preview'
    : isLeaveNow
      ? 'Now'
      : isPreDawn &&
          timeline.firstSunlitTimestampMs !== null &&
          Math.abs(clampedValue - timeline.firstSunlitTimestampMs) < MINUTE_MS
        ? 'First sunlit hour'
        : 'Later today';

  return (
    <section
      className="time-scrubber-bar"
      aria-label="Departure time scrubber"
      data-testid="time-scrubber-bar"
    >
      <div className="time-scrubber-header">
        <button
          type="button"
          className={`leave-now-btn ${isLeaveNow ? 'leave-now-btn--active' : ''}`}
          data-testid="leave-now-button"
          aria-pressed={isLeaveNow}
          disabled={isPostSunset}
          onClick={onLeaveNow}
        >
          Leave now
        </button>

        <div className="time-scrubber-readout" data-testid="scrubber-time-label">
          <strong>{formatClockTime(clampedValue)}</strong>
          <span className="time-scrubber-mode">{modeCaption}</span>
        </div>

        <span className="time-scrubber-sunset">
          Sunset {formatClockTime(maxMs)}
        </span>
      </div>

      {isPostSunset && (
        <p
          className="time-scrubber-notice"
          data-testid="post-sunset-notice"
          role="status"
        >
          Sun is below 3° for today — Leave now is unavailable. Scrub today’s
          daylight bar in preview mode.
        </p>
      )}

      <div className="time-scrubber-track-wrap">
        <div
          className="neighbourhood-sun-bar"
          data-testid="neighbourhood-sun-bar"
          aria-hidden="true"
        >
          {barSamples.map((sample) => {
            const pct = Math.round(sample.sunlitFraction * 100);
            const alpha = Math.max(0.12, sample.sunlitFraction);
            return (
              <span
                key={sample.timestampMs}
                className="sun-bar-slot"
                data-testid="sun-bar-slot"
                style={{
                  backgroundColor:
                    pct > 0
                      ? `rgba(245, 158, 11, ${alpha.toFixed(2)})`
                      : '#cbd5e1',
                }}
              />
            );
          })}
        </div>

        <input
          type="range"
          className="time-scrubber-input"
          data-testid="time-scrubber-input"
          aria-label="Later-today departure time"
          min={minMs}
          max={maxMs}
          step={MINUTE_MS}
          value={clampedValue}
          onChange={(event) => onScrubTimestamp(Number(event.target.value))}
        />
      </div>

      <div className="time-scrubber-axis" aria-hidden="true">
        <span>{formatClockTime(minMs)}</span>
        <span>{formatClockTime(maxMs)}</span>
      </div>
    </section>
  );
}
