import { describe, expect, it, vi } from 'vitest';
import {
  buildOpenMeteoLisbonUrl,
  classifySkyCover,
  computeClearSkyDirectIrradianceWm2,
  evaluateSkyCoverAt,
  LISBON_SKY_COVER_CENTROID,
  loadSkyCoverForecast,
  parseOpenMeteoForecast,
  SKY_COVER_CACHE_KEY,
  SKY_COVER_REFRESH_INTERVAL_MS,
  type StorageLike,
} from '../../src/weather/sky-cover';

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

describe('Sky Cover unit seam — irradiance classification and 30-minute Lisbon caching', () => {
  it('queries Open-Meteo using Lisbon fixed city-centre centroid and requests direct solar irradiance', () => {
    const url = new URL(buildOpenMeteoLisbonUrl());
    expect(url.origin).toBe('https://api.open-meteo.com');
    expect(url.pathname).toBe('/v1/forecast');
    expect(Number(url.searchParams.get('latitude'))).toBeCloseTo(
      LISBON_SKY_COVER_CENTROID.lat,
      4,
    );
    expect(Number(url.searchParams.get('longitude'))).toBeCloseTo(
      LISBON_SKY_COVER_CENTROID.lon,
      4,
    );
    expect(url.searchParams.get('hourly')).toContain('direct_radiation');
    expect(url.searchParams.get('forecast_days')).toBe('2');
    expect(url.searchParams.get('timezone')).toBe('UTC');
  });

  it('classifies Clear, Partly cloudy, and Overcast from direct solar irradiance relative to clear-sky potential and avoids false overcast from thin high cirrus', () => {
    // Lisbon equinox midday (~51 deg solar elevation)
    const clearSkyMidday = computeClearSkyDirectIrradianceWm2(51);
    expect(clearSkyMidday).toBeGreaterThan(600);
    expect(clearSkyMidday).toBeLessThan(800);

    // Full clear sun (~95% of clear-sky potential)
    expect(classifySkyCover(clearSkyMidday * 0.95, 51)).toBe('clear');

    // Thin high cirrus: still transmits ~78% of direct solar irradiance -> Clear, not Overcast
    expect(classifySkyCover(clearSkyMidday * 0.78, 51)).toBe('clear');

    // Broken cumulus (~45% of clear-sky potential) -> Partly cloudy
    expect(classifySkyCover(clearSkyMidday * 0.45, 51)).toBe('partly-cloudy');

    // Thick overcast deck (~10% of clear-sky potential) -> Overcast
    expect(classifySkyCover(clearSkyMidday * 0.1, 51)).toBe('overcast');

    // Below 3-degree daylight cutoff -> null (do not report false Overcast at night)
    expect(classifySkyCover(0, 2.5)).toBeNull();
  });

  it('parses Open-Meteo hourly direct irradiance and evaluates Sky Cover across today', () => {
    const nowMs = Date.parse('2025-03-20T12:30:00Z');
    const payload = {
      hourly: {
        time: [
          '2025-03-20T10:00',
          '2025-03-20T12:00',
          '2025-03-20T13:00',
          '2025-03-20T15:00',
        ],
        direct_radiation_instant: [520, 660, 310, 45],
      },
    };

    const forecast = parseOpenMeteoForecast(payload, nowMs);
    expect(forecast).not.toBeNull();
    expect(forecast!.dateKey).toBe('2025-03-20');
    expect(evaluateSkyCoverAt(forecast!, Date.parse('2025-03-20T12:00:00Z'))).toBe(
      'clear',
    );
    expect(evaluateSkyCoverAt(forecast!, Date.parse('2025-03-20T13:00:00Z'))).toBe(
      'partly-cloudy',
    );
    expect(evaluateSkyCoverAt(forecast!, Date.parse('2025-03-20T15:00:00Z'))).toBe(
      'overcast',
    );
  });

  it('caches today forecast locally and refreshes at most every 30 minutes while online', async () => {
    const storage = new MemoryStorage();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        hourly: {
          time: ['2025-03-20T12:00', '2025-03-20T13:00'],
          direct_radiation: [650, 620],
        },
      }),
    }));

    const t0 = Date.parse('2025-03-20T12:00:00Z');
    const first = await loadSkyCoverForecast({
      nowMs: t0,
      isOnline: true,
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(first.status).toBe('ready');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(storage.getItem(SKY_COVER_CACHE_KEY)).not.toBeNull();

    // 15 minutes later (< 30 min): serves from cache with zero network requests
    const second = await loadSkyCoverForecast({
      nowMs: t0 + 15 * 60_000,
      isOnline: true,
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(second.status).toBe('ready');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 30 minutes later (>= 30 min): refreshes from Open-Meteo
    const third = await loadSkyCoverForecast({
      nowMs: t0 + SKY_COVER_REFRESH_INTERVAL_MS,
      isOnline: true,
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(third.status).toBe('ready');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('uses valid today cache when offline and reports unavailable-offline when no valid cache exists for today', async () => {
    const storage = new MemoryStorage();
    const fetchMock = vi.fn(async () => {
      throw new Error('Network offline');
    });

    const t0 = Date.parse('2025-03-20T12:00:00Z');

    // No cache + offline -> unavailable-offline
    const emptyOffline = await loadSkyCoverForecast({
      nowMs: t0,
      isOnline: false,
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(emptyOffline.status).toBe('unavailable-offline');
    expect(fetchMock).not.toHaveBeenCalled();

    // Seed cache for today, then go offline 2 hours later -> still valid for today
    storage.setItem(
      SKY_COVER_CACHE_KEY,
      JSON.stringify({
        version: 1,
        city: 'lisbon',
        dateKey: '2025-03-20',
        fetchedAtMs: t0,
        hourly: [{ timestampMs: t0, directRadiationWm2: 650 }],
      }),
    );

    const cachedOffline = await loadSkyCoverForecast({
      nowMs: t0 + 2 * 60 * 60_000,
      isOnline: false,
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(cachedOffline.status).toBe('ready');

    // Next day offline -> yesterday's cache is invalid -> unavailable-offline
    const nextDayOffline = await loadSkyCoverForecast({
      nowMs: Date.parse('2025-03-21T12:00:00Z'),
      isOnline: false,
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(nextDayOffline.status).toBe('unavailable-offline');
  });
});
