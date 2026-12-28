import { formatClockTime } from '../planner/clock-format';
import type { DaylightTimeline } from '../planner/walk-planner';
import {
  evaluateSkyCoverAt,
  formatSkyCoverLabel,
  type SkyCoverCategory,
  type SkyCoverState,
} from '../weather/sky-cover';

const MINUTE_MS = 60_000;

export type DepartureMode = 'leave-now' | 'later-today' | 'preview';

interface TimeScrubberBarProps {
  timeline: DaylightTimeline | null;
  nowTimestampMs: number;
  selectedTimestampMs: number;
  departureMode: DepartureMode;
  skyCoverState?: SkyCoverState;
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
  skyCoverState,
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
  // In the final minutes before sunset, include the bracketing sample at/before minMs
  // so the bar reflects remaining daylight rather than falling back to morning/midday.
  let barSamples = visibleSamples;
  if (barSamples.length < 2 && timeline.samples.length > 0) {
    let beforeIdx = -1;
    for (let i = 0; i < timeline.samples.length; i++) {
      if (timeline.samples[i].timestampMs <= minMs) {
        beforeIdx = i;
      } else {
        break;
      }
    }
    const startSample =
      beforeIdx >= 0 ? timeline.samples[beforeIdx] : timeline.samples[0];
    barSamples =
      visibleSamples.length > 0 && visibleSamples[0].timestampMs === startSample.timestampMs
        ? visibleSamples
        : [startSample, ...visibleSamples];
  }

  const skyCoverForecast =
    skyCoverState?.status === 'ready' ? skyCoverState.forecast : null;
  const slotSkyCovers: Array<SkyCoverCategory | null> = skyCoverForecast
    ? barSamples.map((sample) =>
        evaluateSkyCoverAt(skyCoverForecast, sample.timestampMs),
      )
    : [];

  let nearestSlotSkyCover: SkyCoverCategory | null = null;
  let nearestSlotDeltaMs = Infinity;
  for (let i = 0; i < slotSkyCovers.length; i++) {
    const category = slotSkyCovers[i];
    if (category === null) continue;
    const deltaMs = Math.abs(barSamples[i].timestampMs - clampedValue);
    if (deltaMs < nearestSlotDeltaMs) {
      nearestSlotDeltaMs = deltaMs;
      nearestSlotSkyCover = category;
    }
  }

  const selectedSkyCover: SkyCoverCategory | null = skyCoverForecast
    ? (evaluateSkyCoverAt(skyCoverForecast, clampedValue) ??
      nearestSlotSkyCover)
    : null;
  const isSkyCoverUnavailable = skyCoverState?.status === 'unavailable-offline';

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
          {selectedSkyCover !== null && (
            <span
              className={`sky-cover-badge sky-cover-badge--${selectedSkyCover}`}
              data-testid="sky-cover-badge"
              data-sky-cover={selectedSkyCover}
            >
              {formatSkyCoverLabel(selectedSkyCover)}
            </span>
          )}
        </div>

        <span className="time-scrubber-sunset">
          Sunset {formatClockTime(maxMs)}
        </span>
      </div>

      {isSkyCoverUnavailable && (
        <p
          className="sky-cover-unavailable"
          data-testid="sky-cover-unavailable"
          role="status"
        >
          Sky Cover unavailable (offline)
        </p>
      )}

      {selectedSkyCover === 'overcast' && (
        <p
          className="sky-cover-overcast-warning"
          data-testid="sky-cover-overcast-warning"
          role="status"
        >
          Overcast sky — direct sun unlikely; Sun Walk scores still use 3D
          geometry.
        </p>
      )}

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
        {skyCoverForecast && (
          <div
            className="sky-cover-bar"
            data-testid="sky-cover-bar"
            aria-hidden="true"
          >
            {barSamples.map((sample, index) => {
              const category = slotSkyCovers[index];
              return (
                <span
                  key={sample.timestampMs}
                  className={`sky-cover-slot ${category ? `sky-cover-slot--${category}` : ''}`}
                  data-testid="sky-cover-slot"
                  data-sky-cover={category ?? 'none'}
                />
              );
            })}
          </div>
        )}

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
