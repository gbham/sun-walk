import { DEFAULT_CITY_TIME_ZONE } from '../planner/clock-format';
import { MIN_SUNLIT_ELEVATION_DEG } from '../planner/segment-sun';
import { computeSolarPosition } from '../planner/solar';

/**
 * Fixed Lisbon city-centre centroid for city-wide Sky Cover queries.
 * Intentionally coarse (~1 km) and static so Open-Meteo never receives user GPS.
 */
export const LISBON_SKY_COVER_CENTROID = {
  lat: 38.72,
  lon: -9.14,
} as const;

export const OPEN_METEO_FORECAST_ENDPOINT =
  'https://api.open-meteo.com/v1/forecast';

export const SKY_COVER_CACHE_KEY = 'sun-walk:sky-cover:lisbon:v1';
export const SKY_COVER_REFRESH_INTERVAL_MS = 30 * 60_000;

const SOLAR_CONSTANT_WM2 = 1361;
const CLEAR_RATIO_THRESHOLD = 0.7;
const PARTLY_CLOUDY_RATIO_THRESHOLD = 0.25;
const MAX_INTERPOLATION_GAP_MS = 90 * 60_000;
const DEG_TO_RAD = Math.PI / 180;

export type SkyCoverCategory = 'clear' | 'partly-cloudy' | 'overcast';

export interface SkyCoverHourlySample {
  timestampMs: number;
  directRadiationWm2: number;
}

export interface CachedSkyCoverForecast {
  version: 1;
  city: 'lisbon';
  dateKey: string;
  fetchedAtMs: number;
  hourly: SkyCoverHourlySample[];
}

export type SkyCoverState =
  | { status: 'loading' }
  | { status: 'ready'; forecast: CachedSkyCoverForecast }
  | { status: 'unavailable-offline' };

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface LoadSkyCoverOptions {
  nowMs: number;
  isOnline: boolean;
  storage: StorageLike | null;
  fetchImpl?: typeof fetch;
}

const LISBON_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: DEFAULT_CITY_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function getLisbonDateKey(timestampMs: number): string {
  return LISBON_DATE_FORMATTER.format(new Date(timestampMs));
}

export function buildOpenMeteoLisbonUrl(): string {
  const url = new URL(OPEN_METEO_FORECAST_ENDPOINT);
  url.searchParams.set('latitude', String(LISBON_SKY_COVER_CENTROID.lat));
  url.searchParams.set('longitude', String(LISBON_SKY_COVER_CENTROID.lon));
  url.searchParams.set(
    'hourly',
    'direct_radiation_instant,direct_radiation',
  );
  // Request 2 UTC days so Europe/Lisbon daylight is always covered even during 00:00-01:00 WEST (UTC+1).
  url.searchParams.set('forecast_days', '2');
  url.searchParams.set('timezone', 'UTC');
  return url.toString();
}

/**
 * Meinel clear-sky direct horizontal irradiance (W/m^2) using Kasten & Young (1989) air mass.
 * Returns 0 below the 3-degree daylight cutoff.
 */
export function computeClearSkyDirectIrradianceWm2(
  solarElevationDeg: number,
): number {
  if (solarElevationDeg < MIN_SUNLIT_ELEVATION_DEG) {
    return 0;
  }
  const elevRad = solarElevationDeg * DEG_TO_RAD;
  const sinElev = Math.sin(elevRad);
  const airMass =
    1 /
    (sinElev +
      0.50572 * Math.pow(solarElevationDeg + 6.07995, -1.6364));
  const clearSkyDni =
    SOLAR_CONSTANT_WM2 * Math.pow(0.7, Math.pow(airMass, 0.678));
  return clearSkyDni * sinElev;
}

/**
 * Classifies Sky Cover from direct solar irradiance relative to clear-sky potential.
 * Thin high cirrus still transmits most direct irradiance and therefore avoids false Overcast.
 */
export function classifySkyCover(
  directRadiationWm2: number,
  solarElevationDeg: number,
): SkyCoverCategory | null {
  const clearSkyWm2 = computeClearSkyDirectIrradianceWm2(solarElevationDeg);
  if (clearSkyWm2 <= 0) {
    return null;
  }
  const ratio = Math.max(0, directRadiationWm2) / clearSkyWm2;
  if (ratio >= CLEAR_RATIO_THRESHOLD) {
    return 'clear';
  }
  if (ratio >= PARTLY_CLOUDY_RATIO_THRESHOLD) {
    return 'partly-cloudy';
  }
  return 'overcast';
}

export function formatSkyCoverLabel(category: SkyCoverCategory): string {
  switch (category) {
    case 'clear':
      return 'Clear';
    case 'partly-cloudy':
      return 'Partly cloudy';
    case 'overcast':
      return 'Overcast';
  }
}

function parseUtcTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(raw);
  const parsed = Date.parse(hasTimezone ? raw : `${raw}Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseOpenMeteoForecast(
  payload: unknown,
  nowMs: number,
): CachedSkyCoverForecast | null {
  if (!payload || typeof payload !== 'object' || !('hourly' in payload)) {
    return null;
  }
  const hourlyObj = (payload as { hourly?: Record<string, unknown> }).hourly;
  if (!hourlyObj || typeof hourlyObj !== 'object') {
    return null;
  }

  const times = hourlyObj.time;
  const radiationSeries = Array.isArray(hourlyObj.direct_radiation_instant)
    ? hourlyObj.direct_radiation_instant
    : hourlyObj.direct_radiation;

  if (!Array.isArray(times) || !Array.isArray(radiationSeries)) {
    return null;
  }

  const count = Math.min(times.length, radiationSeries.length);
  const hourly: SkyCoverHourlySample[] = [];
  for (let i = 0; i < count; i++) {
    const timestampMs = parseUtcTimestampMs(times[i]);
    const rawRad = radiationSeries[i];
    if (timestampMs === null || typeof rawRad !== 'number' || !Number.isFinite(rawRad)) {
      continue;
    }
    hourly.push({
      timestampMs,
      directRadiationWm2: Math.max(0, rawRad),
    });
  }

  if (hourly.length === 0) {
    return null;
  }

  hourly.sort((a, b) => a.timestampMs - b.timestampMs);

  return {
    version: 1,
    city: 'lisbon',
    dateKey: getLisbonDateKey(nowMs),
    fetchedAtMs: nowMs,
    hourly,
  };
}

function interpolateDirectRadiationWm2(
  hourly: readonly SkyCoverHourlySample[],
  timestampMs: number,
): number | null {
  if (hourly.length === 0) return null;

  let prev: SkyCoverHourlySample | null = null;
  let next: SkyCoverHourlySample | null = null;

  for (const sample of hourly) {
    if (sample.timestampMs === timestampMs) {
      return sample.directRadiationWm2;
    }
    if (sample.timestampMs < timestampMs) {
      prev = sample;
    } else {
      next = sample;
      break;
    }
  }

  if (
    prev &&
    next &&
    next.timestampMs - prev.timestampMs <= MAX_INTERPOLATION_GAP_MS
  ) {
    const t =
      (timestampMs - prev.timestampMs) / (next.timestampMs - prev.timestampMs);
    return (
      prev.directRadiationWm2 +
      t * (next.directRadiationWm2 - prev.directRadiationWm2)
    );
  }

  const nearest =
    prev && next
      ? timestampMs - prev.timestampMs <= next.timestampMs - timestampMs
        ? prev
        : next
      : (prev ?? next);

  if (!nearest || Math.abs(nearest.timestampMs - timestampMs) > MAX_INTERPOLATION_GAP_MS) {
    return null;
  }
  return nearest.directRadiationWm2;
}

export function evaluateSkyCoverAt(
  forecast: CachedSkyCoverForecast,
  timestampMs: number,
): SkyCoverCategory | null {
  const directRadiationWm2 = interpolateDirectRadiationWm2(
    forecast.hourly,
    timestampMs,
  );
  if (directRadiationWm2 === null) {
    return null;
  }
  const { elevationDeg } = computeSolarPosition(
    timestampMs,
    LISBON_SKY_COVER_CENTROID.lat,
    LISBON_SKY_COVER_CENTROID.lon,
  );
  return classifySkyCover(directRadiationWm2, elevationDeg);
}

export function readCachedSkyCoverForecast(
  storage: StorageLike | null,
  nowMs: number,
): CachedSkyCoverForecast | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SKY_COVER_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedSkyCoverForecast>;
    if (
      parsed.version !== 1 ||
      parsed.city !== 'lisbon' ||
      typeof parsed.dateKey !== 'string' ||
      typeof parsed.fetchedAtMs !== 'number' ||
      !Array.isArray(parsed.hourly) ||
      parsed.hourly.length === 0
    ) {
      return null;
    }
    if (parsed.dateKey !== getLisbonDateKey(nowMs)) {
      return null;
    }
    return parsed as CachedSkyCoverForecast;
  } catch {
    return null;
  }
}

function writeCachedSkyCoverForecast(
  storage: StorageLike | null,
  forecast: CachedSkyCoverForecast,
): void {
  if (!storage) return;
  try {
    storage.setItem(SKY_COVER_CACHE_KEY, JSON.stringify(forecast));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export async function loadSkyCoverForecast(
  options: LoadSkyCoverOptions,
): Promise<SkyCoverState> {
  const { nowMs, isOnline, storage, fetchImpl = fetch } = options;
  const cached = readCachedSkyCoverForecast(storage, nowMs);

  const isFresh =
    cached !== null &&
    nowMs - cached.fetchedAtMs >= 0 &&
    nowMs - cached.fetchedAtMs < SKY_COVER_REFRESH_INTERVAL_MS;

  if (cached && isFresh) {
    return { status: 'ready', forecast: cached };
  }

  if (!isOnline) {
    return cached
      ? { status: 'ready', forecast: cached }
      : { status: 'unavailable-offline' };
  }

  try {
    const response = await fetchImpl(buildOpenMeteoLisbonUrl());
    if (response.ok) {
      const payload: unknown = await response.json();
      const forecast = parseOpenMeteoForecast(payload, nowMs);
      if (forecast) {
        writeCachedSkyCoverForecast(storage, forecast);
        return { status: 'ready', forecast };
      }
    }
  } catch {
    // Fall back to cached today forecast or unavailable-offline state
  }

  return cached
    ? { status: 'ready', forecast: cached }
    : { status: 'unavailable-offline' };
}
