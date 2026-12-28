import { describe, expect, it } from 'vitest';
import {
  encodeCityPack,
  type PlaceEntry,
  type StreetSegmentInput,
} from '../../src/city-pack/format';
import { createMutedBasemapStyle } from '../../src/map/sun-map-style';
import { createWalkPlanner } from '../../src/planner/walk-planner';
import { createPlannerWorkerHandler } from '../../src/planner/worker-protocol';

// Lisbon equinox midday (~12:30 UTC, solar elevation ~51 deg, azimuth ~180 deg)
const LISBON_MIDDAY_MS = Date.parse('2025-03-20T12:30:00Z');
// Lisbon equinox low sun below 3 deg (~18:30 UTC, solar elevation ~1 deg)
const LISBON_BELOW_CUTOFF_MS = Date.parse('2025-03-20T18:30:00Z');

function uniformHorizons(bins: number, angleDeg: number): number[] {
  return Array.from({ length: bins }, () => angleDeg);
}

function buildPackWithPlaces(
  places: readonly PlaceEntry[],
  segments?: readonly StreetSegmentInput[],
): ArrayBuffer {
  return encodeCityPack({
    azimuthBins: 72,
    sampleHeightCm: 160,
    center: { lat: 38.7117, lon: -9.1369 },
    nodes: [
      { lat: 38.7102, lon: -9.1375 }, // 0: south-west (sunlit plaza edge)
      { lat: 38.7102, lon: -9.1363 }, // 1: south-east (sunlit plaza edge)
      { lat: 38.7132, lon: -9.1375 }, // 2: north-west (deep shaded canyon)
      { lat: 38.7132, lon: -9.1363 }, // 3: north-east (deep shaded canyon)
    ],
    segments: segments ?? [
      {
        startNode: 0,
        endNode: 1,
        lengthMeters: 104,
        hasDualSidewalks: true,
        leftHorizonDeg: uniformHorizons(72, 10),
        rightHorizonDeg: uniformHorizons(72, 12),
      },
      {
        startNode: 2,
        endNode: 3,
        lengthMeters: 104,
        hasDualSidewalks: false,
        leftHorizonDeg: uniformHorizons(72, 80),
        rightHorizonDeg: uniformHorizons(72, 80),
      },
    ],
    places,
  });
}

describe('Walk Planner seam — local place search and nearby Sunlit suggestions', () => {
  it('matches streets, squares, transit stops, landmarks, and miradouros case- and diacritic-insensitively', () => {
    const packBuffer = buildPackWithPlaces([
      { name: 'Rua Augusta', category: 'street', lat: 38.7117, lon: -9.1375 },
      {
        name: 'Praça do Comércio',
        category: 'square',
        lat: 38.7102,
        lon: -9.1369,
      },
      { name: 'Baixa-Chiado', category: 'transit', lat: 38.7112, lon: -9.1387 },
      {
        name: 'Elevador de Santa Justa',
        category: 'landmark',
        lat: 38.7122,
        lon: -9.1387,
      },
      {
        name: 'Miradouro de Santa Luzia',
        category: 'miradouro',
        lat: 38.7102,
        lon: -9.1365,
      },
    ]);

    const planner = createWalkPlanner(packBuffer);

    expect(planner.searchPlaces({ query: 'praca comercio' })).toEqual([
      {
        name: 'Praça do Comércio',
        category: 'square',
        lat: 38.7102,
        lon: -9.1369,
      },
    ]);

    expect(planner.searchPlaces({ query: 'baixa chiado' })).toEqual([
      {
        name: 'Baixa-Chiado',
        category: 'transit',
        lat: 38.7112,
        lon: -9.1387,
      },
    ]);

    expect(
      planner.searchPlaces({ query: 'SANTA' }).map((p) => p.name),
    ).toEqual(['Elevador de Santa Justa', 'Miradouro de Santa Luzia']);

    expect(planner.searchPlaces({ query: '   ' })).toEqual([]);
  });

  it('ranks prefix matches ahead of substring matches and orders ties by distance when near is provided', () => {
    const packBuffer = buildPackWithPlaces([
      {
        name: 'Arco da Rua Augusta',
        category: 'landmark',
        lat: 38.7102,
        lon: -9.1369,
      },
      {
        name: 'Rua Augusta Sul',
        category: 'street',
        lat: 38.7128,
        lon: -9.1375,
      },
      {
        name: 'Rua Augusta Norte',
        category: 'street',
        lat: 38.7105,
        lon: -9.1375,
      },
    ]);

    const planner = createWalkPlanner(packBuffer);
    const results = planner.searchPlaces({
      query: 'Rua Augusta',
      near: { lat: 38.7104, lon: -9.1375 },
    });

    expect(results.map((r) => r.name)).toEqual([
      'Rua Augusta Norte',
      'Rua Augusta Sul',
      'Arco da Rua Augusta',
    ]);
    expect(results[0].distanceMeters).toBeDefined();
    expect(results[0].distanceMeters!).toBeLessThan(results[1].distanceMeters!);
  });

  it('suggests only nearby Sunlit miradouros and squares ordered by proximity, excluding shaded spots and other categories', () => {
    const packBuffer = buildPackWithPlaces([
      // On sunlit segment 0 (lat 38.7102, horizon 10-12 deg)
      {
        name: 'Praça do Comércio',
        category: 'square',
        lat: 38.7102,
        lon: -9.1369,
      },
      {
        name: 'Miradouro de Santa Luzia',
        category: 'miradouro',
        lat: 38.7102,
        lon: -9.1363,
      },
      {
        name: 'Rua Augusta',
        category: 'street',
        lat: 38.7102,
        lon: -9.1372,
      },
      {
        name: 'Cais do Sodré',
        category: 'transit',
        lat: 38.7102,
        lon: -9.1374,
      },
      {
        name: 'Arco da Rua Augusta',
        category: 'landmark',
        lat: 38.7102,
        lon: -9.1371,
      },
      // On shaded segment 1 (lat 38.7132, horizon 80 deg)
      {
        name: 'Largo de São Domingos',
        category: 'square',
        lat: 38.7132,
        lon: -9.1369,
      },
      {
        name: 'Miradouro do Carmo',
        category: 'miradouro',
        lat: 38.7132,
        lon: -9.1374,
      },
    ]);

    const planner = createWalkPlanner(packBuffer);
    const suggestions = planner.suggestSunlitPlaces({
      near: { lat: 38.7102, lon: -9.1364 },
      timestampMs: LISBON_MIDDAY_MS,
    });

    expect(suggestions.map((s) => s.name)).toEqual([
      'Miradouro de Santa Luzia',
      'Praça do Comércio',
    ]);
    expect(suggestions.every((s) => s.sunlit)).toBe(true);
    expect(suggestions[0].distanceMeters).toBeLessThan(
      suggestions[1].distanceMeters,
    );

    // Below 3 deg solar elevation, no Street Segment is Sunlit
    expect(
      planner.suggestSunlitPlaces({
        near: { lat: 38.7102, lon: -9.1364 },
        timestampMs: LISBON_BELOW_CUTOFF_MS,
      }),
    ).toEqual([]);

    // Distant Sunlit spots beyond maxDistanceMeters are excluded
    expect(
      planner
        .suggestSunlitPlaces({
          near: { lat: 38.7102, lon: -9.1364 },
          timestampMs: LISBON_MIDDAY_MS,
          maxDistanceMeters: 30,
        })
        .map((s) => s.name),
    ).toEqual(['Miradouro de Santa Luzia']);
  });

  it('keeps the map style free of permanent POI pin layers', () => {
    const style = createMutedBasemapStyle('/fixtures/lisbon-baixa-buildings.geojson');
    expect(style.layers.filter((layer) => layer.type === 'symbol')).toEqual([]);
    expect(
      style.layers
        .filter((layer) => layer.type === 'circle')
        .map((layer) => layer.id),
    ).toEqual(['route-endpoints-circle', 'live-gps-halo', 'live-gps-dot']);
  });

  it('serves search-places and suggest-sunlit-places across the Worker protocol boundary', () => {
    const packBuffer = buildPackWithPlaces([
      {
        name: 'Praça do Comércio',
        category: 'square',
        lat: 38.7102,
        lon: -9.1369,
      },
      {
        name: 'Baixa-Chiado',
        category: 'transit',
        lat: 38.7102,
        lon: -9.1374,
      },
      {
        name: 'Largo de São Domingos',
        category: 'square',
        lat: 38.7132,
        lon: -9.1369,
      },
    ]);

    const handleMessage = createPlannerWorkerHandler();

    const beforeLoad = handleMessage({
      id: 1,
      type: 'search-places',
      request: { query: 'baixa' },
    });
    expect(beforeLoad.ok).toBe(false);

    const loaded = handleMessage({ id: 2, type: 'load-pack', packBuffer });
    expect(loaded.ok).toBe(true);

    const searchResp = handleMessage({
      id: 3,
      type: 'search-places',
      request: { query: 'baixa' },
    });
    expect(searchResp.ok).toBe(true);
    if (searchResp.ok && searchResp.type === 'place-search-results') {
      expect(searchResp.results.map((r) => r.name)).toEqual(['Baixa-Chiado']);
    }

    const suggestResp = handleMessage({
      id: 4,
      type: 'suggest-sunlit-places',
      request: {
        near: { lat: 38.7102, lon: -9.1369 },
        timestampMs: LISBON_MIDDAY_MS,
      },
    });
    expect(suggestResp.ok).toBe(true);
    if (suggestResp.ok && suggestResp.type === 'sunlit-suggestions') {
      expect(suggestResp.suggestions.map((s) => s.name)).toEqual([
        'Praça do Comércio',
      ]);
    }
  });
});
