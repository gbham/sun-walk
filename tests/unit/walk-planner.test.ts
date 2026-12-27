import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

  it('round-trips per-segment elevation gain/loss, mapped stairs, and bundled place gazetteer', () => {
    const packBuffer = encodeCityPack({
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.711, lon: -9.137 },
        { lat: 38.712, lon: -9.137 },
        { lat: 38.712, lon: -9.136 },
      ],
      segments: [
        {
          startNode: 0,
          endNode: 1,
          lengthMeters: 110,
          hasDualSidewalks: true,
          isStairs: false,
          elevationGainMeters: 8.5,
          elevationLossMeters: 1.2,
          leftHorizonDeg: uniformHorizons(72, 10),
          rightHorizonDeg: uniformHorizons(72, 40),
        },
        {
          startNode: 1,
          endNode: 2,
          lengthMeters: 45,
          hasDualSidewalks: false,
          isStairs: true,
          elevationGainMeters: 14.3,
          elevationLossMeters: 0,
          leftHorizonDeg: uniformHorizons(72, 65),
          rightHorizonDeg: uniformHorizons(72, 65),
        },
      ],
      places: [
        {
          name: 'Miradouro de Santa Luzia',
          category: 'miradouro',
          lat: 38.7118,
          lon: -9.1303,
        },
        {
          name: 'Praça do Comércio',
          category: 'square',
          lat: 38.7078,
          lon: -9.1366,
        },
        {
          name: 'Baixa-Chiado',
          category: 'transit',
          lat: 38.7106,
          lon: -9.1401,
        },
      ],
    });

    const planner = createWalkPlanner(packBuffer);
    const info = planner.getPackInfo();

    expect(info.version).toBe(2);
    expect(info.segments[0]).toMatchObject({
      segmentId: 0,
      hasDualSidewalks: true,
      isStairs: false,
      elevationGainMeters: 8.5,
      elevationLossMeters: 1.2,
    });
    expect(info.segments[1]).toMatchObject({
      segmentId: 1,
      hasDualSidewalks: false,
      isStairs: true,
      elevationGainMeters: 14.3,
      elevationLossMeters: 0,
    });
    expect(info.places).toEqual([
      {
        name: 'Miradouro de Santa Luzia',
        category: 'miradouro',
        lat: 38.7118,
        lon: -9.1303,
      },
      {
        name: 'Praça do Comércio',
        category: 'square',
        lat: 38.7078,
        lon: -9.1366,
      },
      {
        name: 'Baixa-Chiado',
        category: 'transit',
        lat: 38.7106,
        lon: -9.1401,
      },
    ]);
  });

  it('loads a binary City Pack built by the offline Python CLI and reproduces Sunlit, Shade, and Sunny Side', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sun-walk-pack-'));
    try {
      const fixturePath = resolve(
        process.cwd(),
        'tests/fixtures/synthetic_lisbon_district.json',
      );
      const outputPath = join(tempDir, 'synthetic-lisbon.swpk');

      execFileSync(
        'python3',
        [
          '-m',
          'city_pack_builder',
          '--input',
          fixturePath,
          '--output',
          outputPath,
        ],
        { cwd: process.cwd(), stdio: 'pipe' },
      );

      const fileBytes = readFileSync(outputPath);
      const packBuffer = fileBytes.buffer.slice(
        fileBytes.byteOffset,
        fileBytes.byteOffset + fileBytes.byteLength,
      );

      // Verify direct Walk Planner seam
      const planner = createWalkPlanner(packBuffer);
      const info = planner.getPackInfo();

      expect(info.version).toBe(2);
      expect(info.sampleHeightCm).toBe(160);
      expect(info.segmentCount).toBe(4);
      expect(info.segments[3].isStairs).toBe(true);
      expect(info.segments[3].elevationGainMeters).toBeCloseTo(12.0, 0);
      expect(info.segments[3].elevationLossMeters).toBe(0);
      expect(info.places.map((p) => p.category)).toEqual([
        'street',
        'square',
        'transit',
        'landmark',
        'miradouro',
      ]);
      expect(info.places[4].name).toBe('Miradouro de Santa Luzia');

      // Morning ESE sun (~24 deg elevation):
      // - Seg 0 (tree-lined avenue, vegetation dropped): Sunlit on both sidewalks
      // - Seg 1 (wide avenue with East building): Sunny Side is left (West) sidewalk
      // - Seg 2 (deep narrow canyon): Shade
      const morning = planner.evaluateSunMap(LISBON_MORNING_MS);
      expect(morning.segments[0]).toEqual({
        segmentId: 0,
        sunlit: true,
        sunnySide: 'both',
      });
      expect(morning.segments[1]).toEqual({
        segmentId: 1,
        sunlit: true,
        sunnySide: 'left',
      });
      expect(morning.segments[2]).toEqual({
        segmentId: 2,
        sunlit: false,
        sunnySide: 'none',
      });

      // Afternoon WSW sun (~24 deg elevation): Seg 1 is open to the west => both sidewalks Sunlit
      const afternoon = planner.evaluateSunMap(LISBON_AFTERNOON_MS);
      expect(afternoon.segments[1]).toEqual({
        segmentId: 1,
        sunlit: true,
        sunnySide: 'both',
      });
      expect(afternoon.segments[2]).toEqual({
        segmentId: 2,
        sunlit: false,
        sunnySide: 'none',
      });

      // Verify Web Worker protocol handler loads the Python-built pack without errors
      const handleMessage = createPlannerWorkerHandler();
      const loaded = handleMessage({ id: 1, type: 'load-pack', packBuffer });
      expect(loaded.ok).toBe(true);
      if (loaded.ok && loaded.type === 'pack-loaded') {
        expect(loaded.packInfo.places).toHaveLength(5);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
