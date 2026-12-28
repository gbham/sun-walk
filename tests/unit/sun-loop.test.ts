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

/**
 * Builds a symmetric N x N grid centered on Lisbon Baixa with ~100m blocks.
 * Even rows/cols are wide sunlit streets; odd rows/cols alternate dual-sidewalk
 * (left sunlit, right shaded) and shaded canyons so loops have real sun/shade
 * trade-offs and Sunny Side cues.
 */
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

describe('Walk Planner Sun Loop seam', () => {
  it('plans 2 to 3 directional 15-minute Sun Loop candidates within ±10% of the chosen duration', () => {
    const planner = createWalkPlanner(buildLisbonGridPack(9, 100));
    const plan = planner.planSunLoops({
      origin: { lat: 38.7117, lon: -9.1369 },
      targetDurationMinutes: 15,
      departureTimestampMs: LISBON_MIDDAY_MS,
    });

    expect(plan.targetDurationMinutes).toBe(15);
    expect(plan.minDurationSeconds).toBe(810);
    expect(plan.maxDurationSeconds).toBe(990);
    expect(plan.candidates.length).toBeGreaterThanOrEqual(2);
    expect(plan.candidates.length).toBeLessThanOrEqual(3);

    const sectors = new Set<string>();
    for (const candidate of plan.candidates) {
      expect(candidate.durationSeconds).toBeGreaterThanOrEqual(810);
      expect(candidate.durationSeconds).toBeLessThanOrEqual(990);
      expect(candidate.steps.length).toBeGreaterThan(2);
      expect(candidate.steps[0].fromNode).toBe(plan.originNode);
      expect(candidate.steps[candidate.steps.length - 1].toNode).toBe(
        plan.originNode,
      );
      expect(candidate.sunlitPercent).toBeGreaterThan(0);
      expect(candidate.sunnySideCueCount).toBeGreaterThan(0);
      sectors.add(candidate.sector);
    }

    // Candidates are fanned across distinct compass sectors
    expect(sectors.size).toBe(plan.candidates.length);
  });

  it('supports 15, 30, 45, and 60-minute presets within ±10% duration bounds and distinct compass sectors', () => {
    const planner = createWalkPlanner(buildLisbonGridPack(11, 140));
    const presets = [15, 30, 45, 60] as const;

    for (const minutes of presets) {
      const plan = planner.planSunLoops({
        origin: { lat: 38.7117, lon: -9.1369 },
        targetDurationMinutes: minutes,
        departureTimestampMs: LISBON_MIDDAY_MS,
      });

      const minSec = minutes * 60 * 0.9;
      const maxSec = minutes * 60 * 1.1;

      expect(plan.candidates.length).toBeGreaterThanOrEqual(2);
      expect(plan.candidates.length).toBeLessThanOrEqual(3);

      const sectors = new Set<string>();
      for (const candidate of plan.candidates) {
        expect(candidate.durationSeconds).toBeGreaterThanOrEqual(minSec);
        expect(candidate.durationSeconds).toBeLessThanOrEqual(maxSec);
        expect(candidate.steps[0].fromNode).toBe(plan.originNode);
        expect(candidate.steps[candidate.steps.length - 1].toNode).toBe(
          plan.originNode,
        );
        sectors.add(candidate.sector);

        // Zero repeated Street Segments in the sunlit body
        const bodySegmentIds = candidate.steps
          .filter((step) => !step.isEndpointLeg)
          .map((step) => step.segmentId);
        expect(new Set(bodySegmentIds).size).toBe(bodySegmentIds.length);
      }
      expect(sectors.size).toBe(plan.candidates.length);
    }
  });

  it('penalizes returning along a parallel street within 40 m in favor of a wider return corridor', () => {
    // Outbound corridor goes North along x=0m (0 -> 1 -> 2, 500m = 400s).
    // Two sunlit return options from node 2 back to node 0:
    // - Hairpin return at x=25m (within 40m): 2 -> 3 (25m) -> 4 (500m) -> 0 (25m) = 550m (total 1050m = 840s, in 15m ±10%)
    // - Wide return at x=80m (>40m): 2 -> 5 (80m) -> 6 (500m) -> 0 (80m) = 660m (total 1160m = 928s, in 15m ±10%)
    // Both are 100% sunlit and inside 15 min ±10% (810s..990s), but the 25m hairpin is penalized.
    const centerLat = 38.7117;
    const centerLon = -9.1369;
    const mToLat = (m: number) => centerLat + m / 111_320;
    const mToLon = (m: number) =>
      centerLon + m / (111_320 * Math.cos((centerLat * Math.PI) / 180));

    const packInput: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: centerLat, lon: centerLon },
      nodes: [
        { lat: mToLat(0), lon: mToLon(0) }, // 0 origin
        { lat: mToLat(250), lon: mToLon(0) }, // 1 outbound mid
        { lat: mToLat(500), lon: mToLon(0) }, // 2 turnaround
        { lat: mToLat(500), lon: mToLon(25) }, // 3 hairpin top (25m east)
        { lat: mToLat(0), lon: mToLon(25) }, // 4 hairpin bottom (25m east)
        { lat: mToLat(500), lon: mToLon(80) }, // 5 wide top (80m east)
        { lat: mToLat(0), lon: mToLon(80) }, // 6 wide bottom (80m east)
      ],
      segments: [
        // Outbound along x=0 (500m)
        { startNode: 0, endNode: 1, lengthMeters: 250, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        { startNode: 1, endNode: 2, lengthMeters: 250, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        // Hairpin return along x=25m (550m)
        { startNode: 2, endNode: 3, lengthMeters: 25, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        { startNode: 3, endNode: 4, lengthMeters: 500, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) }, // seg 3 (hairpin)
        { startNode: 4, endNode: 0, lengthMeters: 25, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        // Wide return along x=80m (660m)
        { startNode: 2, endNode: 5, lengthMeters: 80, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        { startNode: 5, endNode: 6, lengthMeters: 500, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) }, // seg 6 (wide)
        { startNode: 6, endNode: 0, lengthMeters: 80, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
      ],
    };

    const planner = createWalkPlanner(encodeCityPack(packInput));
    const plan = planner.planSunLoops({
      origin: { lat: mToLat(0), lon: mToLon(0) },
      targetDurationMinutes: 15,
      departureTimestampMs: LISBON_MIDDAY_MS,
    });

    expect(plan.candidates.length).toBeGreaterThanOrEqual(1);
    const bestLoop = plan.candidates[0];
    const segIds = bestLoop.steps.map((s) => s.segmentId);
    // Uses the 80m wide corridor (seg 6) and avoids the 25m parallel hairpin (seg 3)
    expect(segIds).toContain(6);
    expect(segIds).not.toContain(3);
  });

  it('retraces an unavoidable shaded Endpoint Leg instead of taking a long shaded detour home, with zero repeats in the sunlit body', () => {
    // Origin (node 0) sits inside a shaded alley with only one fast way out:
    //   - Fast shaded Endpoint Leg: 0 -> 1 (20m = 16s Shade)
    //   - Long shaded back-alley detour: 0 -> 6 (300m = 240s Shade) connecting to node 3
    // From sunlit anchor node 1, a clean sunlit square loop:
    //   1 -> 2 (270m) -> 3 (270m) -> 4 (270m) -> 1 (270m) = 1080m = 864s
    // Total with retraced 20m Endpoint Leg: 1120m = 896s (right inside 15 min ±10%: 810s..990s)
    // Longest Shade Stretch = 16s (NOT 240s!).
    const centerLat = 38.7117;
    const centerLon = -9.1369;
    const mToLat = (m: number) => centerLat + m / 111_320;
    const mToLon = (m: number) =>
      centerLon + m / (111_320 * Math.cos((centerLat * Math.PI) / 180));

    const packInput: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: centerLat, lon: centerLon },
      nodes: [
        { lat: mToLat(0), lon: mToLon(0) }, // 0 shaded origin
        { lat: mToLat(20), lon: mToLon(0) }, // 1 sunlit anchor
        { lat: mToLat(290), lon: mToLon(0) }, // 2 NW corner
        { lat: mToLat(290), lon: mToLon(270) }, // 3 NE corner
        { lat: mToLat(20), lon: mToLon(270) }, // 4 SE corner
      ],
      segments: [
        // seg 0: fast 20m shaded Endpoint Leg (0 <-> 1)
        { startNode: 0, endNode: 1, lengthMeters: 20, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
        // seg 1..4: 1080m sunlit loop body (1 -> 2 -> 3 -> 4 -> 1)
        { startNode: 1, endNode: 2, lengthMeters: 270, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        { startNode: 2, endNode: 3, lengthMeters: 270, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        { startNode: 3, endNode: 4, lengthMeters: 270, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        { startNode: 4, endNode: 1, lengthMeters: 270, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        // seg 5: long 300m shaded detour from origin directly to node 4 (avoided!)
        { startNode: 0, endNode: 4, lengthMeters: 300, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
      ],
    };

    const planner = createWalkPlanner(encodeCityPack(packInput));
    const plan = planner.planSunLoops({
      origin: { lat: mToLat(0), lon: mToLon(0) },
      targetDurationMinutes: 15,
      departureTimestampMs: LISBON_MIDDAY_MS,
    });

    expect(plan.candidates.length).toBeGreaterThanOrEqual(1);
    const loop = plan.candidates[0];
    expect(loop.durationSeconds).toBeCloseTo(896, 1);
    expect(loop.longestShadeStretchSeconds).toBeCloseTo(16, 1);

    // First and last steps retrace the unavoidable shaded Endpoint Leg (seg 0)
    expect(loop.steps[0].segmentId).toBe(0);
    expect(loop.steps[0].isEndpointLeg).toBe(true);
    expect(loop.steps[loop.steps.length - 1].segmentId).toBe(0);
    expect(loop.steps[loop.steps.length - 1].isEndpointLeg).toBe(true);

    // Did not take the 300m shaded detour (seg 5)
    expect(loop.steps.map((s) => s.segmentId)).not.toContain(5);

    // Zero repeated Street Segments in the sunlit body
    const bodySegments = loop.steps
      .filter((s) => !s.isEndpointLeg)
      .map((s) => s.segmentId);
    expect(new Set(bodySegments).size).toBe(bodySegments.length);
  });

  it('serves plan-sun-loops messages across the Worker protocol boundary', () => {
    const packBuffer = buildLisbonGridPack(9, 100);
    const handleMessage = createPlannerWorkerHandler();

    const beforeLoad = handleMessage({
      id: 1,
      type: 'plan-sun-loops',
      request: {
        origin: { lat: 38.7117, lon: -9.1369 },
        targetDurationMinutes: 15,
        departureTimestampMs: LISBON_MIDDAY_MS,
      },
    });
    expect(beforeLoad.ok).toBe(false);

    handleMessage({ id: 2, type: 'load-pack', packBuffer });

    const planned = handleMessage({
      id: 3,
      type: 'plan-sun-loops',
      request: {
        origin: { lat: 38.7117, lon: -9.1369 },
        targetDurationMinutes: 15,
        departureTimestampMs: LISBON_MIDDAY_MS,
      },
    });
    expect(planned.ok).toBe(true);
    if (planned.ok && planned.type === 'sun-loops') {
      expect(planned.plan.candidates.length).toBeGreaterThanOrEqual(2);
      expect(planned.plan.candidates.length).toBeLessThanOrEqual(3);
      for (const candidate of planned.plan.candidates) {
        expect(candidate.durationSeconds).toBeGreaterThanOrEqual(810);
        expect(candidate.durationSeconds).toBeLessThanOrEqual(990);
      }
    }
  });

  it('excludes mapped stairs and avoids steep climbs (>10%) in Sun Loops when Avoid stairs & steep climbs is enabled', () => {
    const centerLat = 38.7117;
    const centerLon = -9.1369;
    const blockMeters = 100;
    const size = 7;
    const dLat = blockMeters / 111_320;
    const dLon =
      blockMeters / (111_320 * Math.cos((centerLat * Math.PI) / 180));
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
    const steepSegmentIds = new Set<number>();

    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (r + 1 < size) {
          // Make the middle-north column (c=3, r=3) mapped stairs
          const isStairs = c === 3 && r === 3;
          // Make the column just east (c=4, r=3) a steep >10% climb (14m over 100m)
          const isSteep = c === 4 && r === 3;
          if (isSteep) steepSegmentIds.add(segments.length);
          segments.push({
            startNode: nodeIdx(r, c),
            endNode: nodeIdx(r + 1, c),
            lengthMeters: blockMeters,
            hasDualSidewalks: true,
            isStairs,
            elevationGainMeters: isStairs ? 6 : isSteep ? 14 : 0,
            elevationLossMeters: 0,
            leftHorizonDeg: uniformHorizons(72, 10),
            rightHorizonDeg: uniformHorizons(72, 12),
          });
        }
        if (c + 1 < size) {
          segments.push({
            startNode: nodeIdx(r, c),
            endNode: nodeIdx(r, c + 1),
            lengthMeters: blockMeters,
            hasDualSidewalks: true,
            leftHorizonDeg: uniformHorizons(72, 10),
            rightHorizonDeg: uniformHorizons(72, 12),
          });
        }
      }
    }

    const planner = createWalkPlanner(
      encodeCityPack({
        azimuthBins: 72,
        sampleHeightCm: 160,
        center: { lat: centerLat, lon: centerLon },
        nodes,
        segments,
      }),
    );

    const plan = planner.planSunLoops({
      origin: { lat: centerLat, lon: centerLon },
      targetDurationMinutes: 15,
      departureTimestampMs: LISBON_MIDDAY_MS,
      avoidStairsAndSteepClimbs: true,
    });

    expect(plan.candidates.length).toBeGreaterThanOrEqual(2);
    for (const candidate of plan.candidates) {
      expect(candidate.durationSeconds).toBeGreaterThanOrEqual(810);
      expect(candidate.durationSeconds).toBeLessThanOrEqual(990);
      expect(candidate.steps.every((s) => !s.isStairs)).toBe(true);
      expect(
        candidate.steps.every((s) => !steepSegmentIds.has(s.segmentId)),
      ).toBe(true);
    }
  });
});
