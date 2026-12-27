import { describe, expect, it } from 'vitest';
import {
  encodeCityPack,
  type CityPackInput,
} from '../../src/city-pack/format';
import { createWalkPlanner } from '../../src/planner/walk-planner';
import { createPlannerWorkerHandler } from '../../src/planner/worker-protocol';

// Lisbon summer solstice solar noon (~12:36 UTC, solar elevation ~74.7 deg, azimuth ~180 deg)
const LISBON_SUMMER_NOON_MS = Date.parse('2025-06-21T12:36:00Z');
// Lisbon equinox morning (~08:30 UTC, sun in ESE ~111 deg, elevation ~24 deg)
const LISBON_MORNING_MS = Date.parse('2025-03-20T08:30:00Z');
// Lisbon equinox afternoon (~16:30 UTC, sun in WSW ~249 deg, elevation ~24 deg)
const LISBON_AFTERNOON_MS = Date.parse('2025-03-20T16:30:00Z');
// Lisbon equinox low sun just above 3 deg (~18:10 UTC, elevation ~5 deg)
const LISBON_ABOVE_CUTOFF_MS = Date.parse('2025-03-20T18:10:00Z');
// Lisbon equinox low sun below 3 deg (~18:30 UTC, elevation ~1 deg)
const LISBON_BELOW_CUTOFF_MS = Date.parse('2025-03-20T18:30:00Z');
// Lisbon night (~22:00 UTC, elevation < 0 deg)
const LISBON_NIGHT_MS = Date.parse('2025-03-20T22:00:00Z');

function uniformHorizons(bins: number, angleDeg: number): number[] {
  return Array.from({ length: bins }, () => angleDeg);
}

function directionalHorizons(
  bins: number,
  angleForAzimuth: (azimuthDeg: number) => number,
): number[] {
  return Array.from({ length: bins }, (_, bin) =>
    angleForAzimuth((bin / bins) * 360),
  );
}

function buildSyntheticCityPack(
  segments: CityPackInput['segments'],
  azimuthBins = 72,
): ArrayBuffer {
  return encodeCityPack({
    azimuthBins,
    sampleHeightCm: 160,
    center: { lat: 38.7117, lon: -9.1369 },
    nodes: [
      { lat: 38.711, lon: -9.137 },
      { lat: 38.712, lon: -9.137 },
      { lat: 38.712, lon: -9.136 },
      { lat: 38.711, lon: -9.136 },
    ],
    segments,
  });
}

describe('Walk Planner seam', () => {
  it('loads a binary City Pack at 1.6 m face height and classifies open vs deep-canyon Street Segments', () => {
    const packBuffer = buildSyntheticCityPack([
      {
        startNode: 0,
        endNode: 1,
        lengthMeters: 110,
        hasDualSidewalks: true,
        leftHorizonDeg: uniformHorizons(72, 0),
        rightHorizonDeg: uniformHorizons(72, 0),
      },
      {
        startNode: 1,
        endNode: 2,
        lengthMeters: 85,
        hasDualSidewalks: false,
        leftHorizonDeg: uniformHorizons(72, 85),
        rightHorizonDeg: uniformHorizons(72, 85),
      },
    ]);

    const planner = createWalkPlanner(packBuffer);
    expect(planner.getPackInfo().sampleHeightCm).toBe(160);

    const snapshot = planner.evaluateSunMap(LISBON_SUMMER_NOON_MS);
    expect(snapshot.solarElevationDeg).toBeGreaterThan(70);
    expect(snapshot.solarAzimuthDeg).toBeGreaterThan(170);
    expect(snapshot.solarAzimuthDeg).toBeLessThan(190);

    expect(snapshot.segments).toEqual([
      { segmentId: 0, sunlit: true, sunnySide: 'both' },
      { segmentId: 1, sunlit: false, sunnySide: 'none' },
    ]);
  });

  it('evaluates left and right sidewalks separately to identify the Sunny Side', () => {
    const packBuffer = buildSyntheticCityPack([
      {
        startNode: 0,
        endNode: 1,
        lengthMeters: 120,
        hasDualSidewalks: true,
        // Morning sun in Lisbon is ~24 deg elevation: left clears 10 deg, right blocked by 45 deg
        leftHorizonDeg: uniformHorizons(72, 10),
        rightHorizonDeg: uniformHorizons(72, 45),
      },
      {
        startNode: 1,
        endNode: 2,
        lengthMeters: 120,
        hasDualSidewalks: true,
        // Left blocked by 50 deg, right clears 12 deg
        leftHorizonDeg: uniformHorizons(72, 50),
        rightHorizonDeg: uniformHorizons(72, 12),
      },
    ]);

    const planner = createWalkPlanner(packBuffer);
    const snapshot = planner.evaluateSunMap(LISBON_MORNING_MS);

    expect(snapshot.segments).toEqual([
      { segmentId: 0, sunlit: true, sunnySide: 'left' },
      { segmentId: 1, sunlit: true, sunnySide: 'right' },
    ]);
  });

  it('marks Street Segments as Shade whenever solar elevation falls below 3 degrees', () => {
    const packBuffer = buildSyntheticCityPack([
      {
        startNode: 0,
        endNode: 1,
        lengthMeters: 100,
        hasDualSidewalks: true,
        leftHorizonDeg: uniformHorizons(72, 0),
        rightHorizonDeg: uniformHorizons(72, 0),
      },
    ]);

    const planner = createWalkPlanner(packBuffer);

    const aboveCutoff = planner.evaluateSunMap(LISBON_ABOVE_CUTOFF_MS);
    expect(aboveCutoff.solarElevationDeg).toBeGreaterThanOrEqual(3);
    expect(aboveCutoff.segments[0]).toEqual({
      segmentId: 0,
      sunlit: true,
      sunnySide: 'both',
    });

    const belowCutoff = planner.evaluateSunMap(LISBON_BELOW_CUTOFF_MS);
    expect(belowCutoff.solarElevationDeg).toBeGreaterThan(0);
    expect(belowCutoff.solarElevationDeg).toBeLessThan(3);
    expect(belowCutoff.segments[0]).toEqual({
      segmentId: 0,
      sunlit: false,
      sunnySide: 'none',
    });

    const night = planner.evaluateSunMap(LISBON_NIGHT_MS);
    expect(night.solarElevationDeg).toBeLessThan(0);
    expect(night.segments[0]).toEqual({
      segmentId: 0,
      sunlit: false,
      sunnySide: 'none',
    });
  });

  it('performs azimuth-dependent O(1) lookups as the sun moves from east to west', () => {
    // Tall building on the east (azimuth 60..150 deg => 60 deg horizon), open to the west (5 deg)
    const eastWall = directionalHorizons(72, (az) =>
      az >= 60 && az <= 150 ? 60 : 5,
    );
    const packBuffer = buildSyntheticCityPack([
      {
        startNode: 0,
        endNode: 1,
        lengthMeters: 95,
        hasDualSidewalks: true,
        leftHorizonDeg: eastWall,
        rightHorizonDeg: eastWall,
      },
    ]);

    const planner = createWalkPlanner(packBuffer);

    expect(planner.evaluateSunMap(LISBON_MORNING_MS).segments[0]).toEqual({
      segmentId: 0,
      sunlit: false,
      sunnySide: 'none',
    });

    expect(planner.evaluateSunMap(LISBON_AFTERNOON_MS).segments[0]).toEqual({
      segmentId: 0,
      sunlit: true,
      sunnySide: 'both',
    });
  });

  it('serves load-pack and evaluate-sun-map messages across the Worker protocol boundary', () => {
    const packBuffer = buildSyntheticCityPack([
      {
        startNode: 0,
        endNode: 1,
        lengthMeters: 100,
        hasDualSidewalks: true,
        leftHorizonDeg: uniformHorizons(72, 10),
        rightHorizonDeg: uniformHorizons(72, 80),
      },
      {
        startNode: 1,
        endNode: 2,
        lengthMeters: 90,
        hasDualSidewalks: false,
        leftHorizonDeg: uniformHorizons(72, 80),
        rightHorizonDeg: uniformHorizons(72, 80),
      },
    ]);

    const handleMessage = createPlannerWorkerHandler();

    const beforeLoad = handleMessage({
      id: 1,
      type: 'evaluate-sun-map',
      timestampMs: LISBON_MORNING_MS,
    });
    expect(beforeLoad.ok).toBe(false);

    const loaded = handleMessage({
      id: 2,
      type: 'load-pack',
      packBuffer,
    });
    expect(loaded.ok).toBe(true);
    if (loaded.ok && loaded.type === 'pack-loaded') {
      expect(loaded.packInfo.segmentCount).toBe(2);
      expect(loaded.packInfo.sampleHeightCm).toBe(160);
    }

    const evaluated = handleMessage({
      id: 3,
      type: 'evaluate-sun-map',
      timestampMs: LISBON_MORNING_MS,
    });
    expect(evaluated.ok).toBe(true);
    if (evaluated.ok && evaluated.type === 'sun-map') {
      expect(evaluated.snapshot.segments).toEqual([
        { segmentId: 0, sunlit: true, sunnySide: 'left' },
        { segmentId: 1, sunlit: false, sunnySide: 'none' },
      ]);
    }
  });
});
