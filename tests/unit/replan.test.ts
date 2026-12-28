import { describe, expect, it } from 'vitest';
import {
  encodeCityPack,
  type CityPackInput,
  type GeoPoint,
  type StreetSegmentInput,
} from '../../src/city-pack/format';
import { createWalkPlanner } from '../../src/planner/walk-planner';
import { createPlannerWorkerHandler } from '../../src/planner/worker-protocol';

// Lisbon equinox midday (~12:30 UTC, solar elevation ~51 deg, azimuth ~180 deg)
const LISBON_MIDDAY_MS = Date.parse('2025-03-20T12:30:00Z');

function uniformHorizons(bins: number, angleDeg: number): number[] {
  return Array.from({ length: bins }, () => angleDeg);
}

function buildLisbonGridPack(size: number, blockMeters = 100): ArrayBuffer {
  const centerLat = 38.7117;
  const centerLon = -9.1369;
  const dLat = blockMeters / 111_320;
  const dLon = blockMeters / (111_320 * Math.cos((centerLat * Math.PI) / 180));
  const half = (size - 1) / 2;

  const nodes: GeoPoint[] = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      nodes.push({
        lat: centerLat + (r - half) * dLat,
        lon: centerLon + (c - half) * dLon,
      });
    }
  }

  const nodeIdx = (r: number, c: number) => r * size + c;
  const segments: StreetSegmentInput[] = [];

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (r + 1 < size) {
        const isDual = c % 2 === 1;
        segments.push({
          startNode: nodeIdx(r, c),
          endNode: nodeIdx(r + 1, c),
          lengthMeters: blockMeters,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 10),
          rightHorizonDeg: uniformHorizons(72, isDual ? 75 : 12),
        });
      }
      if (c + 1 < size) {
        const isDual = r % 2 === 1;
        segments.push({
          startNode: nodeIdx(r, c),
          endNode: nodeIdx(r, c + 1),
          lengthMeters: blockMeters,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 10),
          rightHorizonDeg: uniformHorizons(72, isDual ? 75 : 12),
        });
      }
    }
  }

  const packInput: CityPackInput = {
    azimuthBins: 72,
    sampleHeightCm: 160,
    center: { lat: centerLat, lon: centerLon },
    nodes,
    segments,
  };
  return encodeCityPack(packInput);
}

describe('Walk Planner mid-walk re-plan seam', () => {
  it('re-plans a fresh Sunny Route from the current GPS position and current time to the destination', () => {
    // Diamond + off-route node:
    // Node 0 (original start) --100m--> Node 1 (current GPS after wandering off-route)
    // Node 1 --125m (horizon 18 deg: Shade at 08:00, Sunlit at 08:30)--> Node 2 (destination)
    // Node 1 --200m (always Sunlit)--> Node 3 --200m (always Sunlit)--> Node 2
    const packInput: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.71, lon: -9.138 }, // 0: original start
        { lat: 38.711, lon: -9.137 }, // 1: current GPS position
        { lat: 38.713, lon: -9.137 }, // 2: destination
        { lat: 38.712, lon: -9.135 }, // 3: sunlit detour waypoint
      ],
      segments: [
        {
          startNode: 0,
          endNode: 1,
          lengthMeters: 100,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 10),
          rightHorizonDeg: uniformHorizons(72, 10),
        },
        {
          startNode: 1,
          endNode: 2,
          lengthMeters: 250,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 18),
          rightHorizonDeg: uniformHorizons(72, 60),
        },
        {
          startNode: 1,
          endNode: 3,
          lengthMeters: 200,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 5),
          rightHorizonDeg: uniformHorizons(72, 5),
        },
        {
          startNode: 3,
          endNode: 2,
          lengthMeters: 200,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 5),
          rightHorizonDeg: uniformHorizons(72, 5),
        },
      ],
    };

    const planner = createWalkPlanner(encodeCityPack(packInput));
    const currentPosition: GeoPoint = { lat: 38.711, lon: -9.137 };
    const destination: GeoPoint = { lat: 38.713, lon: -9.137 };

    // At 08:00 UTC (sun ~15 deg), direct segment 1->2 is shaded; later at 08:30 UTC (sun ~20 deg),
    // segment 1->2's left sidewalk becomes Sunlit so re-planning at 08:30 takes the direct route
    // with a left Sunny Side cue.
    const earlyMs = Date.parse('2025-03-20T08:00:00Z');
    const laterMs = Date.parse('2025-03-20T08:30:00Z');

    const earlyReplan = planner.replanWalk({
      kind: 'sunny-route',
      currentPosition,
      destination,
      currentTimestampMs: earlyMs,
    });
    expect(earlyReplan.kind).toBe('sunny-route');
    expect(earlyReplan.returnMode).toBe('sunny-route');
    expect(earlyReplan.candidate).not.toBeNull();
    // At 08:00 UTC, direct segment 1->2 is a 200s Shade Stretch, so re-plan takes sunlit detour 1->3->2
    expect(earlyReplan.candidate!.steps.map((s) => s.segmentId)).toEqual([
      2, 3,
    ]);
    expect(earlyReplan.candidate!.sunlitPercent).toBe(100);

    const laterReplan = planner.replanWalk({
      kind: 'sunny-route',
      currentPosition,
      destination,
      currentTimestampMs: laterMs,
    });
    expect(laterReplan.candidate).not.toBeNull();
    // At 08:30 UTC, segment 1->2's left sidewalk is Sunlit, so re-plan takes direct segment 1
    expect(laterReplan.candidate!.steps.map((s) => s.segmentId)).toEqual([1]);
    expect(laterReplan.candidate!.steps[0].sunlit).toBe(true);
    expect(laterReplan.candidate!.steps[0].sunnySide).toBe('left');
    expect(laterReplan.candidate!.durationSeconds).toBeCloseTo(200, 1);
  });

  it('re-plans a Sun Loop back to the original start targeting the remaining loop clock before expiry', () => {
    const planner = createWalkPlanner(buildLisbonGridPack(9, 100));
    const packInfo = planner.getPackInfo();
    const originalStart = packInfo.center;
    // Walker wandered 2 blocks east of original start (~160s direct return)
    const dLon = 200 / (111_320 * Math.cos((originalStart.lat * Math.PI) / 180));
    const currentPosition: GeoPoint = {
      lat: originalStart.lat,
      lon: originalStart.lon + dLon,
    };

    // 10 minutes (600s) remain on the loop clock
    const remainingSeconds = 600;
    const replan = planner.replanWalk({
      kind: 'sun-loop',
      currentPosition,
      originalStart,
      currentTimestampMs: LISBON_MIDDAY_MS + 5 * 60_000,
      remainingSeconds,
    });

    expect(replan.kind).toBe('sun-loop');
    expect(replan.returnMode).toBe('loop-budget');
    expect(replan.candidate).not.toBeNull();

    const route = replan.candidate!;
    // Targets remaining loop clock within ±10% (540s–660s)
    expect(route.durationSeconds).toBeGreaterThanOrEqual(540);
    expect(route.durationSeconds).toBeLessThanOrEqual(660);
    expect(route.sunlitPercent).toBeGreaterThan(0);

    // Starts at current GPS node and ends at original start node
    const startStep = route.steps[0];
    const endStep = route.steps[route.steps.length - 1];
    expect(startStep.start.lon).toBeCloseTo(currentPosition.lon, 3);
    expect(endStep.end.lat).toBeCloseTo(originalStart.lat, 3);
    expect(endStep.end.lon).toBeCloseTo(originalStart.lon, 3);

    // No repeated Street Segments (no back-and-forth pacing)
    const segmentIds = route.steps.map((s) => s.segmentId);
    expect(new Set(segmentIds).size).toBe(segmentIds.length);
  });

  it('falls back to the fastest sunlit return to the original start once the loop clock has expired', () => {
    const planner = createWalkPlanner(buildLisbonGridPack(9, 100));
    const packInfo = planner.getPackInfo();
    const originalStart = packInfo.center;
    const dLon = 200 / (111_320 * Math.cos((originalStart.lat * Math.PI) / 180));
    const currentPosition: GeoPoint = {
      lat: originalStart.lat,
      lon: originalStart.lon + dLon,
    };

    const expiredReplan = planner.replanWalk({
      kind: 'sun-loop',
      currentPosition,
      originalStart,
      currentTimestampMs: LISBON_MIDDAY_MS + 16 * 60_000,
      remainingSeconds: 0,
    });

    expect(expiredReplan.kind).toBe('sun-loop');
    expect(expiredReplan.returnMode).toBe('fastest-sunlit-return');
    expect(expiredReplan.candidate).not.toBeNull();

    const route = expiredReplan.candidate!;
    // 200m at 4.5 km/h (1.25 m/s) = 160s fastest sunlit return
    expect(route.durationSeconds).toBeCloseTo(160, 0);
    expect(route.sunlitPercent).toBe(100);
    const startStep = route.steps[0];
    const endStep = route.steps[route.steps.length - 1];
    expect(startStep.start.lon).toBeCloseTo(currentPosition.lon, 3);
    expect(endStep.end.lat).toBeCloseTo(originalStart.lat, 3);
    expect(endStep.end.lon).toBeCloseTo(originalStart.lon, 3);

    // Also falls back to fastest sunlit return when remaining time is shorter than the fastest path
    const tightReplan = planner.replanWalk({
      kind: 'sun-loop',
      currentPosition,
      originalStart,
      currentTimestampMs: LISBON_MIDDAY_MS + 14 * 60_000,
      remainingSeconds: 60,
    });
    expect(tightReplan.returnMode).toBe('fastest-sunlit-return');
    expect(tightReplan.candidate!.durationSeconds).toBeCloseTo(160, 0);
  });

  it('serves mid-walk re-plan requests over the Web Worker protocol', () => {
    const handler = createPlannerWorkerHandler();
    const packBuffer = buildLisbonGridPack(7, 100);
    const loaded = handler({ id: 1, type: 'load-pack', packBuffer });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok || loaded.type !== 'pack-loaded') {
      throw new Error('Expected pack-loaded response');
    }

    const origin = loaded.packInfo.center;
    const dLon = 100 / (111_320 * Math.cos((origin.lat * Math.PI) / 180));
    const currentPosition: GeoPoint = {
      lat: origin.lat,
      lon: origin.lon + dLon,
    };

    const response = handler({
      id: 2,
      type: 'replan-walk',
      request: {
        kind: 'sun-loop',
        currentPosition,
        originalStart: origin,
        currentTimestampMs: LISBON_MIDDAY_MS + 10 * 60_000,
        remainingSeconds: 0,
      },
    });

    expect(response.ok).toBe(true);
    if (!response.ok || response.type !== 'replanned-walk') {
      throw new Error('Expected replanned-walk response');
    }
    expect(response.result.returnMode).toBe('fastest-sunlit-return');
    expect(response.result.candidate).not.toBeNull();
  });
});
