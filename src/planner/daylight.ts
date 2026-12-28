import type { CityPack } from '../city-pack/format';
import {
  azimuthToBin,
  evaluateSegmentAtSolar,
  MIN_SUNLIT_ELEVATION_DEG,
} from './segment-sun';
import { DEFAULT_CITY_TIME_ZONE } from './clock-format';
import { computeSolarPosition } from './solar';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const COARSE_STEP_MS = 10 * MINUTE_MS;
const SAMPLE_STEP_MS = 15 * MINUTE_MS;

export type DaylightPhase = 'pre-dawn' | 'daylight' | 'post-sunset';

export interface DaylightWindow {
  /** First minute today where solar elevation reaches >= 3 degrees, or null. */
  sunriseTimestampMs: number | null;
  /** First minute after solar peak where solar elevation drops below 3 degrees, or null. */
  sunsetTimestampMs: number | null;
}

export interface DaylightSample {
  timestampMs: number;
  solarElevationDeg: number;
  sunlitCount: number;
  shadeCount: number;
  sunlitFraction: number;
}

export interface DaylightTimeline extends DaylightWindow {
  referenceTimestampMs: number;
  phase: DaylightPhase;
  /** First daylight sample today with at least one Sunlit Street Segment (or sunriseTimestampMs). */
  firstSunlitTimestampMs: number | null;
  /** Ordered neighbourhood-sun samples across today's daylight window. */
  samples: DaylightSample[];
}

const LOCAL_PARTS_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: DEFAULT_CITY_TIME_ZONE,
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function localCalendarDayStartMs(timestampMs: number): number {
  const parts = LOCAL_PARTS_FORMATTER.formatToParts(new Date(timestampMs));
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === 'hour') hour = Number(part.value);
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }
  const msWithinDay =
    ((hour * 60 + minute) * 60 + second) * 1000 +
    (((timestampMs % 1000) + 1000) % 1000);
  return timestampMs - msWithinDay;
}

function findFirstMinuteMeeting(
  lowMs: number,
  highMs: number,
  predicate: (timestampMs: number) => boolean,
): number {
  let lo = Math.ceil(lowMs / MINUTE_MS);
  let hi = Math.floor(highMs / MINUTE_MS);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (predicate(mid * MINUTE_MS)) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo * MINUTE_MS;
}

export function findDaylightWindow(
  referenceTimestampMs: number,
  latDeg: number,
  lonDeg: number,
): DaylightWindow {
  const dayStartMs = localCalendarDayStartMs(referenceTimestampMs);
  const dayEndMs = dayStartMs + DAY_MS;

  let sunriseTimestampMs: number | null = null;
  let sunsetTimestampMs: number | null = null;

  let prevMs = dayStartMs;
  let prevAbove =
    computeSolarPosition(prevMs, latDeg, lonDeg).elevationDeg >=
    MIN_SUNLIT_ELEVATION_DEG;

  for (
    let t = dayStartMs + COARSE_STEP_MS;
    t <= dayEndMs;
    t += COARSE_STEP_MS
  ) {
    const above =
      computeSolarPosition(t, latDeg, lonDeg).elevationDeg >=
      MIN_SUNLIT_ELEVATION_DEG;

    if (!prevAbove && above && sunriseTimestampMs === null) {
      sunriseTimestampMs = findFirstMinuteMeeting(
        prevMs,
        t,
        (ms) =>
          computeSolarPosition(ms, latDeg, lonDeg).elevationDeg >=
          MIN_SUNLIT_ELEVATION_DEG,
      );
    } else if (prevAbove && !above && sunriseTimestampMs !== null) {
      sunsetTimestampMs = findFirstMinuteMeeting(
        prevMs,
        t,
        (ms) =>
          computeSolarPosition(ms, latDeg, lonDeg).elevationDeg <
          MIN_SUNLIT_ELEVATION_DEG,
      );
      break;
    }

    prevMs = t;
    prevAbove = above;
  }

  return { sunriseTimestampMs, sunsetTimestampMs };
}

function classifyDaylightPhase(
  referenceTimestampMs: number,
  window: DaylightWindow,
): DaylightPhase {
  const { sunriseTimestampMs, sunsetTimestampMs } = window;
  if (sunriseTimestampMs === null || sunsetTimestampMs === null) {
    return 'post-sunset';
  }
  if (referenceTimestampMs < sunriseTimestampMs) {
    return 'pre-dawn';
  }
  if (referenceTimestampMs >= sunsetTimestampMs) {
    return 'post-sunset';
  }
  return 'daylight';
}

function buildSampleTimestamps(
  sunriseTimestampMs: number,
  sunsetTimestampMs: number,
): number[] {
  const timestamps: number[] = [sunriseTimestampMs];
  const firstAligned =
    Math.ceil((sunriseTimestampMs + MINUTE_MS) / SAMPLE_STEP_MS) *
    SAMPLE_STEP_MS;
  for (let t = firstAligned; t < sunsetTimestampMs; t += SAMPLE_STEP_MS) {
    timestamps.push(t);
  }
  if (timestamps[timestamps.length - 1] !== sunsetTimestampMs) {
    timestamps.push(sunsetTimestampMs);
  }
  return timestamps;
}

export function computeDaylightTimeline(
  pack: CityPack,
  referenceTimestampMs: number,
): DaylightTimeline {
  const window = findDaylightWindow(
    referenceTimestampMs,
    pack.center.lat,
    pack.center.lon,
  );
  const phase = classifyDaylightPhase(referenceTimestampMs, window);

  if (window.sunriseTimestampMs === null || window.sunsetTimestampMs === null) {
    return {
      referenceTimestampMs,
      phase,
      sunriseTimestampMs: null,
      sunsetTimestampMs: null,
      firstSunlitTimestampMs: null,
      samples: [],
    };
  }

  const timestamps = buildSampleTimestamps(
    window.sunriseTimestampMs,
    window.sunsetTimestampMs,
  );
  const samples: DaylightSample[] = [];
  let firstSunlitTimestampMs: number | null = null;

  for (const ts of timestamps) {
    const { azimuthDeg, elevationDeg } = computeSolarPosition(
      ts,
      pack.center.lat,
      pack.center.lon,
    );
    const binIndex = azimuthToBin(azimuthDeg, pack.azimuthBins);
    let sunlitCount = 0;
    for (let i = 0; i < pack.segmentCount; i++) {
      if (evaluateSegmentAtSolar(pack, i, binIndex, elevationDeg).sunlit) {
        sunlitCount++;
      }
    }
    const shadeCount = pack.segmentCount - sunlitCount;
    const sunlitFraction =
      pack.segmentCount > 0 ? sunlitCount / pack.segmentCount : 0;

    if (firstSunlitTimestampMs === null && sunlitCount > 0) {
      firstSunlitTimestampMs = ts;
    }

    samples.push({
      timestampMs: ts,
      solarElevationDeg: elevationDeg,
      sunlitCount,
      shadeCount,
      sunlitFraction,
    });
  }

  return {
    referenceTimestampMs,
    phase,
    sunriseTimestampMs: window.sunriseTimestampMs,
    sunsetTimestampMs: window.sunsetTimestampMs,
    firstSunlitTimestampMs:
      firstSunlitTimestampMs ?? window.sunriseTimestampMs,
    samples,
  };
}
