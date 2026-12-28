import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  decodeCityPack,
  encodeCityPack,
  extractSegmentGeometries,
  type GeoPoint,
  type StreetSegmentInput,
} from '../../src/city-pack/format';
import {
  applyStreetSegmentSunStates,
  buildStaticStreetSegmentsGeoJson,
  createMutedBasemapStyle,
  STREET_SEGMENTS_LAYER_ID,
  STREET_SEGMENTS_SOURCE_ID,
} from '../../src/map/sun-map-style';
import {
  azimuthToBin,
  evaluateSegmentAtSolar,
  findNearestStreetSegment,
} from '../../src/planner/segment-sun';
import { createCityPackSpatialIndex } from '../../src/planner/spatial-index';
import { findNearestNode } from '../../src/planner/sunny-route';
import { createWalkPlanner } from '../../src/planner/walk-planner';

// Lisbon equinox midday (~12:30 UTC, solar elevation ~51 deg, azimuth ~180 deg)
const LISBON_MIDDAY_MS = Date.parse('2025-03-20T12:30:00Z');
// Lisbon equinox morning (~08:30 UTC, solar elevation ~24 deg, azimuth ~111 deg)
const LISBON_MORNING_MS = Date.parse('2025-03-20T08:30:00Z');

const GRID_SIZE = 125; // 125x125 = 15,625 nodes, 2 * 125 * 124 = 31,000 Street Segments
const STEP_LAT = 0.00072; // ~80 m N-S
const STEP_LON = 0.00092; // ~80 m E-W at 38.7 deg N
const ORIGIN_LAT = 38.68;
const ORIGIN_LON = -9.2;
const AZIMUTH_BINS = 72;

function buildSyntheticCityGridPack(): ArrayBuffer {
  const nodes: GeoPoint[] = new Array(GRID_SIZE * GRID_SIZE);
  for (let row = 0; row < GRID_SIZE; row++) {
    const lat = ORIGIN_LAT + row * STEP_LAT;
    for (let col = 0; col < GRID_SIZE; col++) {
      nodes[row * GRID_SIZE + col] = {
        lat,
        lon: ORIGIN_LON + col * STEP_LON,
      };
    }
  }

  const openHorizons = new Array<number>(AZIMUTH_BINS).fill(10);
  const canyonHorizons = new Array<number>(AZIMUTH_BINS).fill(65);
  const halfSunnyLeft = new Array<number>(AZIMUTH_BINS).fill(12);
  const halfSunnyRight = new Array<number>(AZIMUTH_BINS).fill(60);

  const segmentCount = 2 * GRID_SIZE * (GRID_SIZE - 1);
  const segments: StreetSegmentInput[] = new Array(segmentCount);
  let segIdx = 0;

  // Horizontal segments (E-W)
  for (let row = 0; row < GRID_SIZE; row++) {
    for (let col = 0; col < GRID_SIZE - 1; col++) {
      const u = row * GRID_SIZE + col;
      const v = u + 1;
      // Alternating sunny avenues and shaded narrow canyons
      const isShadedCanyon = row % 3 === 1 && col % 2 === 0;
      const isHalfSunny = row % 3 === 2;
      segments[segIdx++] = {
        startNode: u,
        endNode: v,
        lengthMeters: 80,
        hasDualSidewalks: !isShadedCanyon,
        leftHorizonDeg: isShadedCanyon
          ? canyonHorizons
          : isHalfSunny
            ? halfSunnyLeft
            : openHorizons,
        rightHorizonDeg: isShadedCanyon
          ? canyonHorizons
          : isHalfSunny
            ? halfSunnyRight
            : openHorizons,
      };
    }
  }

  // Vertical segments (N-S)
  for (let row = 0; row < GRID_SIZE - 1; row++) {
    for (let col = 0; col < GRID_SIZE; col++) {
      const u = row * GRID_SIZE + col;
      const v = u + GRID_SIZE;
      const isShadedCanyon = col % 3 === 1 && row % 2 === 1;
      segments[segIdx++] = {
        startNode: u,
        endNode: v,
        lengthMeters: 80,
        hasDualSidewalks: !isShadedCanyon,
        leftHorizonDeg: isShadedCanyon ? canyonHorizons : openHorizons,
        rightHorizonDeg: isShadedCanyon ? canyonHorizons : openHorizons,
      };
    }
  }

  const center: GeoPoint = {
    lat: ORIGIN_LAT + ((GRID_SIZE - 1) * STEP_LAT) / 2,
    lon: ORIGIN_LON + ((GRID_SIZE - 1) * STEP_LON) / 2,
  };

  return encodeCityPack({
    azimuthBins: AZIMUTH_BINS,
    sampleHeightCm: 160,
    center,
    nodes,
    segments,
  });
}

describe('City-scale performance hardening (~31,000 Street Segments)', () => {
  const packBuffer = buildSyntheticCityGridPack();
  const pack = decodeCityPack(packBuffer);
  const geometries = extractSegmentGeometries(pack);
  const planner = createWalkPlanner(packBuffer);
  const spatialIndex = createCityPackSpatialIndex(pack, geometries);

  it('builds a 125x125 synthetic grid with 15,625 nodes and 31,000 Street Segments', () => {
    expect(pack.nodeCount).toBe(15_625);
    expect(pack.segmentCount).toBe(31_000);
  });

  it('evaluates the full 31,000-segment sun map in well under 50 ms', () => {
    // Warm up JIT
    planner.evaluateSunMap(LISBON_MORNING_MS);

    const start = performance.now();
    const snapshot = planner.evaluateSunMap(LISBON_MIDDAY_MS);
    const elapsedMs = performance.now() - start;

    expect(snapshot.segments).toHaveLength(31_000);
    expect(elapsedMs).toBeLessThan(50);

    // Spot-check exact equivalence with single-segment evaluator
    const binIndex = azimuthToBin(snapshot.solarAzimuthDeg, pack.azimuthBins);
    for (const sampleId of [0, 1, 123, 15_500, 30_999]) {
      expect(snapshot.segments[sampleId]).toEqual(
        evaluateSegmentAtSolar(
          pack,
          sampleId,
          binIndex,
          snapshot.solarElevationDeg,
        ),
      );
    }
  });

  it('matches brute-force nearest-node and nearest-segment queries exactly in < 1 ms', () => {
    // Deterministic pseudo-random query points covering interior, corners, and outside bounds
    const queries: GeoPoint[] = [
      { lat: ORIGIN_LAT - 0.005, lon: ORIGIN_LON - 0.005 },
      {
        lat: ORIGIN_LAT + GRID_SIZE * STEP_LAT + 0.004,
        lon: ORIGIN_LON + GRID_SIZE * STEP_LON + 0.004,
      },
      { lat: ORIGIN_LAT, lon: ORIGIN_LON },
    ];
    let seed = 1337;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let i = 0; i < 47; i++) {
      queries.push({
        lat: ORIGIN_LAT + nextRand() * (GRID_SIZE - 1) * STEP_LAT,
        lon: ORIGIN_LON + nextRand() * (GRID_SIZE - 1) * STEP_LON,
      });
    }

    // Warm up
    spatialIndex.findNearestNode(queries[0]);
    spatialIndex.findNearestSegment(queries[0]);

    const nodeStart = performance.now();
    const indexedNodes = queries.map((pt) =>
      findNearestNode(pack, pt, spatialIndex),
    );
    const avgNodeMs = (performance.now() - nodeStart) / queries.length;

    const segStart = performance.now();
    const indexedSegments = queries.map((pt) =>
      findNearestStreetSegment(pt, geometries, spatialIndex),
    );
    const avgSegMs = (performance.now() - segStart) / queries.length;

    expect(avgNodeMs).toBeLessThan(1);
    expect(avgSegMs).toBeLessThan(1);

    for (let i = 0; i < queries.length; i++) {
      expect(indexedNodes[i]).toBe(findNearestNode(pack, queries[i]));
      expect(indexedSegments[i]).toBe(
        findNearestStreetSegment(queries[i], geometries),
      );
    }
  });

  it('plans Sunny Routes across a 31,000-segment city grid in well under 500 ms', () => {
    const origin: GeoPoint = {
      lat: ORIGIN_LAT + 50 * STEP_LAT,
      lon: ORIGIN_LON + 50 * STEP_LON,
    };
    const destination: GeoPoint = {
      lat: ORIGIN_LAT + 65 * STEP_LAT,
      lon: ORIGIN_LON + 65 * STEP_LON,
    };

    const start = performance.now();
    const plan = planner.planSunnyRoutes({
      origin,
      destination,
      departureTimestampMs: LISBON_MIDDAY_MS,
    });
    const elapsedMs = performance.now() - start;

    expect(plan.candidates.length).toBeGreaterThanOrEqual(1);
    expect(plan.candidates[0].steps.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(500);
  });

  it('plans Sun Loops on a 31,000-segment city grid in well under 500 ms', () => {
    const origin: GeoPoint = {
      lat: ORIGIN_LAT + 62 * STEP_LAT,
      lon: ORIGIN_LON + 62 * STEP_LON,
    };

    const start = performance.now();
    const plan = planner.planSunLoops({
      origin,
      targetDurationMinutes: 30,
      departureTimestampMs: LISBON_MIDDAY_MS,
    });
    const elapsedMs = performance.now() - start;

    expect(plan.candidates.length).toBeGreaterThanOrEqual(1);
    expect(plan.candidates[0].steps.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(500);
  });

  it('uses static GeoJSON geometry and MapLibre feature-state diffing for scrub repaints', () => {
    const style = createMutedBasemapStyle('/fixtures/lisbon-baixa-buildings.geojson');
    const streetLayer = style.layers.find(
      (layer) => layer.id === STREET_SEGMENTS_LAYER_ID,
    );
    expect(streetLayer).toBeDefined();
    expect(streetLayer?.type).toBe('line');
    if (streetLayer?.type === 'line') {
      expect(streetLayer.paint?.['line-color']).toEqual([
        'case',
        ['boolean', ['feature-state', 'sunlit'], false],
        '#f59e0b',
        '#475569',
      ]);
    }

    const staticGeoJson = buildStaticStreetSegmentsGeoJson(geometries.slice(0, 5));
    expect(staticGeoJson.features).toHaveLength(5);
    expect(staticGeoJson.features[0]).toMatchObject({
      id: 0,
      properties: { segmentId: 0 },
    });

    const calls: Array<{ source: string; id: number; sunlit: boolean }> = [];
    const mockTarget = {
      setFeatureState(
        feature: { source: string; id: number },
        state: { sunlit: boolean },
      ) {
        calls.push({ source: feature.source, id: feature.id, sunlit: state.sunlit });
      },
    };

    const frame1 = [
      { segmentId: 0, sunlit: true, sunnySide: 'both' as const },
      { segmentId: 1, sunlit: false, sunnySide: 'none' as const },
      { segmentId: 2, sunlit: true, sunnySide: 'left' as const },
    ];
    const first = applyStreetSegmentSunStates(mockTarget, frame1, null);
    expect(first.updatedCount).toBe(3);
    expect(first.sunlitCount).toBe(2);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual({
      source: STREET_SEGMENTS_SOURCE_ID,
      id: 0,
      sunlit: true,
    });

    // Identical frame triggers zero setFeatureState calls
    calls.length = 0;
    const same = applyStreetSegmentSunStates(mockTarget, frame1, first.nextSunlit);
    expect(same.updatedCount).toBe(0);
    expect(calls).toHaveLength(0);

    // Only the 1 changed segment triggers setFeatureState
    const frame2 = [
      { segmentId: 0, sunlit: true, sunnySide: 'both' as const },
      { segmentId: 1, sunlit: true, sunnySide: 'right' as const },
      { segmentId: 2, sunlit: true, sunnySide: 'left' as const },
    ];
    const second = applyStreetSegmentSunStates(mockTarget, frame2, same.nextSunlit);
    expect(second.updatedCount).toBe(1);
    expect(second.sunlitCount).toBe(3);
    expect(calls).toEqual([
      { source: STREET_SEGMENTS_SOURCE_ID, id: 1, sunlit: true },
    ]);
  });
});
