import { describe, expect, it } from 'vitest';
import {
  encodeCityPack,
  type CityPackInput,
} from '../../src/city-pack/format';
import { createWalkPlanner } from '../../src/planner/walk-planner';
import { createPlannerWorkerHandler } from '../../src/planner/worker-protocol';

// Lisbon equinox morning (~08:30 UTC, sun in ESE ~111 deg, elevation ~24 deg)
const LISBON_MORNING_MS = Date.parse('2025-03-20T08:30:00Z');

function uniformHorizons(bins: number, angleDeg: number): number[] {
  return Array.from({ length: bins }, () => angleDeg);
}

describe('Walk Planner Sunny Route seam', () => {
  it('plans a Sunny Route at 4.5 km/h and picks the Sunny Side on dual-sidewalk Street Segments', () => {
    // 3 nodes in a line: 0 --(125m, left sunlit)--> 1 --(125m, right sunlit)--> 2
    // At 4.5 km/h (1.25 m/s), each 125m segment takes 100 seconds. Total = 200s.
    const packInput: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.711, lon: -9.137 },
        { lat: 38.712, lon: -9.137 },
        { lat: 38.713, lon: -9.137 },
      ],
      segments: [
        {
          startNode: 0,
          endNode: 1,
          lengthMeters: 125,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 10),
          rightHorizonDeg: uniformHorizons(72, 60),
        },
        {
          startNode: 1,
          endNode: 2,
          lengthMeters: 125,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 60),
          rightHorizonDeg: uniformHorizons(72, 10),
        },
      ],
    };

    const planner = createWalkPlanner(encodeCityPack(packInput));
    const plan = planner.planSunnyRoutes({
      origin: { lat: 38.711, lon: -9.137 },
      destination: { lat: 38.713, lon: -9.137 },
      departureTimestampMs: LISBON_MORNING_MS,
    });

    expect(plan.candidates.length).toBeGreaterThanOrEqual(1);
    const route = plan.candidates[0];
    expect(route.durationSeconds).toBeCloseTo(200, 1);
    expect(route.sunlitPercent).toBe(100);
    expect(route.longestShadeStretchSeconds).toBe(0);
    expect(route.steps.map((s) => s.sunnySide)).toEqual(['left', 'right']);
    expect(route.steps.map((s) => s.segmentId)).toEqual([0, 1]);
  });

  it('evaluates each Street Segment at the exact minute the walker reaches it as the sun moves', () => {
    // Lisbon equinox: at 08:00 UTC sun elevation is ~15 deg; 30 min later (08:30 UTC) it is ~20 deg.
    const departureMs = Date.parse('2025-03-20T08:00:00Z');
    // Segment 0 (0->1): 2250m = 1800s (30 min at 4.5 km/h), open sky
    // Segment 1 (1->2): 150m, horizon 18 deg -> Shade at 08:00, Sunlit at 08:30
    // Segment 2+3 (1->3->2): 250m + 250m = 500m, always Sunlit (0 deg)
    const packInput: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.71, lon: -9.137 },
        { lat: 38.712, lon: -9.137 },
        { lat: 38.713, lon: -9.137 },
        { lat: 38.7125, lon: -9.135 },
      ],
      segments: [
        {
          startNode: 0,
          endNode: 1,
          lengthMeters: 2250,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 1,
          endNode: 2,
          lengthMeters: 150,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 18),
          rightHorizonDeg: uniformHorizons(72, 18),
        },
        {
          startNode: 1,
          endNode: 3,
          lengthMeters: 250,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 3,
          endNode: 2,
          lengthMeters: 250,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
      ],
    };

    const planner = createWalkPlanner(encodeCityPack(packInput));
    expect(planner.evaluateSunMap(departureMs).segments[1].sunlit).toBe(false);
    expect(
      planner.evaluateSunMap(departureMs + 1800 * 1000).segments[1].sunlit,
    ).toBe(true);

    const plan = planner.planSunnyRoutes({
      origin: { lat: 38.71, lon: -9.137 },
      destination: { lat: 38.713, lon: -9.137 },
      departureTimestampMs: departureMs,
    });

    const primary = plan.candidates[0];
    expect(primary.steps.map((s) => s.segmentId)).toEqual([0, 1]);
    expect(primary.steps[1].arrivalTimestampMs).toBe(departureMs + 1800 * 1000);
    expect(primary.steps[1].sunlit).toBe(true);
    expect(primary.sunlitPercent).toBe(100);
  });

  it('forgives brief shaded street crossings under 30 seconds instead of detouring', () => {
    // Route A (direct): Sunlit (100m) -> Shade crossing (25m = 20s < 30s) -> Sunlit (100m) -> Shade crossing (25m = 20s < 30s) -> Sunlit (100m)
    // Total Route A = 350m = 280s (two 20s crossings, both forgiven)
    // Route B (sunlit detour): 420m = 336s (100% sunlit, 56s slower)
    // Even for Max Sun, <30s crossings are forgiven so the 280s direct route wins!
    const packInput: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.71, lon: -9.137 }, // 0 origin
        { lat: 38.711, lon: -9.137 }, // 1
        { lat: 38.7112, lon: -9.137 }, // 2
        { lat: 38.7122, lon: -9.137 }, // 3
        { lat: 38.7124, lon: -9.137 }, // 4
        { lat: 38.7134, lon: -9.137 }, // 5 destination
        { lat: 38.7117, lon: -9.135 }, // 6 detour midpoint
      ],
      segments: [
        {
          startNode: 0,
          endNode: 1,
          lengthMeters: 100,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 1,
          endNode: 2,
          lengthMeters: 25, // 20s crossing
          hasDualSidewalks: false,
          leftHorizonDeg: uniformHorizons(72, 85),
          rightHorizonDeg: uniformHorizons(72, 85),
        },
        {
          startNode: 2,
          endNode: 3,
          lengthMeters: 100,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 3,
          endNode: 4,
          lengthMeters: 25, // 20s crossing
          hasDualSidewalks: false,
          leftHorizonDeg: uniformHorizons(72, 85),
          rightHorizonDeg: uniformHorizons(72, 85),
        },
        {
          startNode: 4,
          endNode: 5,
          lengthMeters: 100,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        // Detour: 0 -> 6 -> 5 (210m + 210m = 420m, 100% sunlit)
        {
          startNode: 0,
          endNode: 6,
          lengthMeters: 210,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 6,
          endNode: 5,
          lengthMeters: 210,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
      ],
    };

    const planner = createWalkPlanner(encodeCityPack(packInput));
    const plan = planner.planSunnyRoutes({
      origin: { lat: 38.71, lon: -9.137 },
      destination: { lat: 38.7134, lon: -9.137 },
      departureTimestampMs: LISBON_MORNING_MS,
    });

    // Primary route takes the direct path with two <30s forgiven crossings
    expect(plan.candidates[0].steps.map((s) => s.segmentId)).toEqual([
      0, 1, 2, 3, 4,
    ]);
    expect(plan.candidates[0].longestShadeStretchSeconds).toBeCloseTo(20, 1);
  });

  it('penalizes continuous Shade Stretches super-linearly over multi-minute shaded corridors', () => {
    // Compare two routes with IDENTICAL total walking time (400s) and IDENTICAL total Shade (160s):
    // Route A (broken shade): four separate 40s Shade stretches interleaved with Sunlit stretches
    //   each 40s stretch -> P(40) = w * (40/60)^2 * 60 = 26.67w => 4 * 26.67w = 106.7w
    // Route B (continuous dark canyon): one unbroken 160s Shade stretch + 240s Sunlit
    //   160s stretch -> P(160) = w * (160/60)^2 * 60 = 426.7w (4x worse than Route A!)
    // Even if Route A is slightly longer (say 440s vs 400s), super-linear penalty prefers Route A!
    const packInput: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.71, lon: -9.137 }, // 0 origin
        // Route A (interleaved short stretches): 0 -> 1 -> 2 -> 3 -> 4 -> 5 -> 6 -> 7 -> 9
        { lat: 38.7105, lon: -9.138 }, // 1
        { lat: 38.711, lon: -9.138 }, // 2
        { lat: 38.7115, lon: -9.138 }, // 3
        { lat: 38.712, lon: -9.138 }, // 4
        { lat: 38.7125, lon: -9.138 }, // 5
        { lat: 38.713, lon: -9.138 }, // 6
        { lat: 38.7135, lon: -9.138 }, // 7
        // Route B (single 160s continuous shaded canyon): 0 -> 8 -> 9
        { lat: 38.712, lon: -9.136 }, // 8
        { lat: 38.714, lon: -9.137 }, // 9 destination
      ],
      segments: [
        // Route A: 4x (50m shade = 40s) + 4x (75m sun = 60s) = 500m = 400s total, 160s total shade, max stretch 40s
        { startNode: 0, endNode: 1, lengthMeters: 50, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
        { startNode: 1, endNode: 2, lengthMeters: 75, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        { startNode: 2, endNode: 3, lengthMeters: 50, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
        { startNode: 3, endNode: 4, lengthMeters: 75, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        { startNode: 4, endNode: 5, lengthMeters: 50, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
        { startNode: 5, endNode: 6, lengthMeters: 75, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        { startNode: 6, endNode: 7, lengthMeters: 50, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
        { startNode: 7, endNode: 9, lengthMeters: 75, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        // Route B: 200m continuous shade (160s) + 300m sun (240s) = 500m = 400s total, 160s total shade, max stretch 160s
        { startNode: 0, endNode: 8, lengthMeters: 200, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
        { startNode: 8, endNode: 9, lengthMeters: 300, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
      ],
    };

    const planner = createWalkPlanner(encodeCityPack(packInput));
    const plan = planner.planSunnyRoutes({
      origin: { lat: 38.71, lon: -9.137 },
      destination: { lat: 38.714, lon: -9.137 },
      departureTimestampMs: LISBON_MORNING_MS,
    });

    const balanced = plan.candidates[0];
    expect(balanced.steps.map((s) => s.segmentId)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ]);
    expect(balanced.longestShadeStretchSeconds).toBeCloseTo(40, 1);
  });

  it('chooses the fastest Endpoint Leg out of Shade when origin sits in Shade and into Shade when destination sits in Shade', () => {
    // Origin (node 0) sits in Shade; Destination (node 5) sits in Shade.
    // Fast origin exit: 0 -> 1 (15m = 12s Shade, < 30s), Slow origin exit: 0 -> 2 (30m = 24s Shade, < 30s)
    // Even below the 30s street-crossing forgiveness threshold, Endpoint Legs are kept as fast on foot as possible.
    // Sunlit middle: 1 -> 3 (200m = 160s Sunlit) and 2 -> 4 (185m = 148s Sunlit)
    // Fast destination entry: 3 -> 5 (15m = 12s Shade), Slow destination entry: 4 -> 5 (30m = 24s Shade)
    const packInput: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.71, lon: -9.137 }, // 0 origin (in Shade)
        { lat: 38.7105, lon: -9.138 }, // 1 fast exit to sun
        { lat: 38.711, lon: -9.136 }, // 2 slow exit to sun
        { lat: 38.7125, lon: -9.138 }, // 3 fast entry to shaded dest
        { lat: 38.712, lon: -9.136 }, // 4 slow entry to shaded dest
        { lat: 38.713, lon: -9.137 }, // 5 destination (in Shade)
      ],
      segments: [
        // 0: fast origin Endpoint Leg (12s shade)
        { startNode: 0, endNode: 1, lengthMeters: 15, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
        // 1: slow origin Endpoint Leg (24s shade)
        { startNode: 0, endNode: 2, lengthMeters: 30, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
        // 2: sunlit avenue between fast exit and fast entry (160s sun; total route 184s)
        { startNode: 1, endNode: 3, lengthMeters: 200, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        // 3: slightly shorter sunlit avenue between slow exit and slow entry (148s sun; total route 196s — slower in shade)
        { startNode: 2, endNode: 4, lengthMeters: 185, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        // 4: fast destination Endpoint Leg (12s shade)
        { startNode: 3, endNode: 5, lengthMeters: 15, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
        // 5: slow destination Endpoint Leg (24s shade)
        { startNode: 4, endNode: 5, lengthMeters: 30, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
      ],
    };

    const planner = createWalkPlanner(encodeCityPack(packInput));
    const plan = planner.planSunnyRoutes({
      origin: { lat: 38.71, lon: -9.137 },
      destination: { lat: 38.713, lon: -9.137 },
      departureTimestampMs: LISBON_MORNING_MS,
    });

    const balanced = plan.candidates[0];
    expect(balanced.steps.map((s) => s.segmentId)).toEqual([0, 2, 4]);
    expect(balanced.steps[0].isEndpointLeg).toBe(true);
    expect(balanced.steps[1].isEndpointLeg).toBe(false);
    expect(balanced.steps[2].isEndpointLeg).toBe(true);
    expect(balanced.longestShadeStretchSeconds).toBeCloseTo(12, 1);
  });

  it('returns 2 to 3 deduplicated Sunny Route candidates spanning Balanced and Max Sun trade-offs', () => {
    // Three distinct corridors from 0 to 5:
    // Fast shaded corridor: 0 -> 1 -> 5 (125m shade + 125m sun = 250m = 200s, 50% sunlit, 100s shade stretch)
    // Mid trade-off:        0 -> 2 -> 5 (75m shade + 275m sun = 350m = 280s, 79% sunlit, 60s shade stretch)
    // Max Sun corridor:     0 -> 3 -> 4 -> 5 (200m + 150m + 200m = 550m = 440s, 100% sunlit, 0s shade stretch)
    const packInput: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.71, lon: -9.137 }, // 0 origin
        { lat: 38.7115, lon: -9.137 }, // 1 fast shaded mid
        { lat: 38.7115, lon: -9.136 }, // 2 mid trade-off
        { lat: 38.711, lon: -9.135 }, // 3 max sun A
        { lat: 38.7125, lon: -9.135 }, // 4 max sun B
        { lat: 38.713, lon: -9.137 }, // 5 destination
      ],
      segments: [
        // Fast shaded corridor
        { startNode: 0, endNode: 1, lengthMeters: 125, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
        { startNode: 1, endNode: 5, lengthMeters: 125, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        // Mid trade-off corridor
        { startNode: 0, endNode: 2, lengthMeters: 75, hasDualSidewalks: false, leftHorizonDeg: uniformHorizons(72, 85), rightHorizonDeg: uniformHorizons(72, 85) },
        { startNode: 2, endNode: 5, lengthMeters: 275, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        // Max Sun corridor
        { startNode: 0, endNode: 3, lengthMeters: 200, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        { startNode: 3, endNode: 4, lengthMeters: 150, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
        { startNode: 4, endNode: 5, lengthMeters: 200, hasDualSidewalks: true, leftHorizonDeg: uniformHorizons(72, 0), rightHorizonDeg: uniformHorizons(72, 0) },
      ],
    };

    const planner = createWalkPlanner(encodeCityPack(packInput));
    const plan = planner.planSunnyRoutes({
      origin: { lat: 38.71, lon: -9.137 },
      destination: { lat: 38.713, lon: -9.137 },
      departureTimestampMs: LISBON_MORNING_MS,
    });

    expect(plan.candidates.length).toBeGreaterThanOrEqual(2);
    expect(plan.candidates.length).toBeLessThanOrEqual(3);

    // Every candidate has a unique sequence of Street Segments
    const signatures = plan.candidates.map((c) =>
      c.steps.map((s) => s.segmentId).join(','),
    );
    expect(new Set(signatures).size).toBe(plan.candidates.length);

    const balanced = plan.candidates[0];
    const maxSun = plan.candidates[plan.candidates.length - 1];
    expect(balanced.label).toBe('Balanced');
    expect(maxSun.label).toBe('Max Sun');
    expect(maxSun.sunlitPercent).toBeGreaterThan(balanced.sunlitPercent);
    expect(maxSun.longestShadeStretchSeconds).toBeLessThan(
      balanced.longestShadeStretchSeconds,
    );
  });

  it('serves plan-sunny-routes messages across the Worker protocol boundary', () => {
    const packBuffer = encodeCityPack({
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.711, lon: -9.137 },
        { lat: 38.712, lon: -9.137 },
      ],
      segments: [
        {
          startNode: 0,
          endNode: 1,
          lengthMeters: 100,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 10),
          rightHorizonDeg: uniformHorizons(72, 70),
        },
      ],
    });

    const handleMessage = createPlannerWorkerHandler();

    const beforeLoad = handleMessage({
      id: 1,
      type: 'plan-sunny-routes',
      request: {
        origin: { lat: 38.711, lon: -9.137 },
        destination: { lat: 38.712, lon: -9.137 },
        departureTimestampMs: LISBON_MORNING_MS,
      },
    });
    expect(beforeLoad.ok).toBe(false);

    handleMessage({ id: 2, type: 'load-pack', packBuffer });

    const planned = handleMessage({
      id: 3,
      type: 'plan-sunny-routes',
      request: {
        origin: { lat: 38.711, lon: -9.137 },
        destination: { lat: 38.712, lon: -9.137 },
        departureTimestampMs: LISBON_MORNING_MS,
      },
    });
    expect(planned.ok).toBe(true);
    if (planned.ok && planned.type === 'sunny-routes') {
      expect(planned.plan.candidates).toHaveLength(1);
      expect(planned.plan.candidates[0].durationSeconds).toBeCloseTo(80, 1);
      expect(planned.plan.candidates[0].steps[0].sunnySide).toBe('left');
    }
  });

  it('adjusts walking times for per-segment elevation gain/loss and mapped stairs around 4.5 km/h and uses adjusted times for arrival-minute sunlight', () => {
    // Lisbon equinox: at 08:00 UTC sun elevation is ~14.4 deg;
    // at 08:20 UTC (~1200s later) sun elevation is ~18.4 deg;
    // at 08:30 UTC (~1800s later) sun elevation is ~20.4 deg.
    const departureMs = Date.parse('2025-03-20T08:00:00Z');

    // Segment 0 (0->1): 1500m flat = 1200s (20 min) at 4.5 km/h,
    //   but with 180m climb (12% uphill grade) it takes > 1800s (> 30 min)!
    // Segment 1 (1->2): 100m, horizon 19 deg -> Shade at 08:20 (flat arrival), Sunlit at 08:30+ (slope-adjusted arrival)
    // Segment 2 (2->3): 100m mapped stairs with 15m climb -> slower than a non-stair 100m 15m-climb segment
    // Segment 3 (3->4): 100m non-stair with 15m climb
    const packInput: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.71, lon: -9.137 }, // 0
        { lat: 38.712, lon: -9.137 }, // 1
        { lat: 38.713, lon: -9.137 }, // 2
        { lat: 38.714, lon: -9.137 }, // 3
        { lat: 38.715, lon: -9.137 }, // 4
      ],
      segments: [
        {
          startNode: 0,
          endNode: 1,
          lengthMeters: 1500,
          hasDualSidewalks: true,
          elevationGainMeters: 180,
          elevationLossMeters: 0,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 1,
          endNode: 2,
          lengthMeters: 100,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 19),
          rightHorizonDeg: uniformHorizons(72, 19),
        },
        {
          startNode: 2,
          endNode: 3,
          lengthMeters: 100,
          hasDualSidewalks: false,
          isStairs: true,
          elevationGainMeters: 15,
          elevationLossMeters: 0,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 3,
          endNode: 4,
          lengthMeters: 100,
          hasDualSidewalks: false,
          isStairs: false,
          elevationGainMeters: 15,
          elevationLossMeters: 0,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
      ],
    };

    const planner = createWalkPlanner(encodeCityPack(packInput));

    // Confirm segment 1 is Shade at flat arrival (08:20) and Sunlit at 08:30+
    expect(
      planner.evaluateSunMap(departureMs + 1200 * 1000).segments[1].sunlit,
    ).toBe(false);
    expect(
      planner.evaluateSunMap(departureMs + 1800 * 1000).segments[1].sunlit,
    ).toBe(true);

    const uphillPlan = planner.planSunnyRoutes({
      origin: { lat: 38.71, lon: -9.137 },
      destination: { lat: 38.715, lon: -9.137 },
      departureTimestampMs: departureMs,
    });

    const uphillRoute = uphillPlan.candidates[0];
    // Uphill 1500m @ 12% takes noticeably longer than 1200s flat time
    expect(uphillRoute.steps[0].durationSeconds).toBeGreaterThan(1700);
    // Arrival at segment 1 uses the slope-adjusted time, so segment 1 is Sunlit!
    expect(uphillRoute.steps[1].arrivalTimestampMs).toBeGreaterThan(
      departureMs + 1700 * 1000,
    );
    expect(uphillRoute.steps[1].sunlit).toBe(true);
    // Mapped stairs (step 2) take longer than non-stair segment with same length and climb (step 3)
    expect(uphillRoute.steps[2].durationSeconds).toBeGreaterThan(
      uphillRoute.steps[3].durationSeconds,
    );

    // Walking in reverse (downhill) is faster than climbing uphill on the same Street Segments
    const downhillPlan = planner.planSunnyRoutes({
      origin: { lat: 38.715, lon: -9.137 },
      destination: { lat: 38.71, lon: -9.137 },
      departureTimestampMs: departureMs,
    });
    expect(downhillPlan.candidates[0].durationSeconds).toBeLessThan(
      uphillRoute.durationSeconds,
    );
  });

  it('breaks ties toward flatter Street Segments among equally Sunlit options without trading away direct sunlight in default mode', () => {
    // Part A: Two 100% Sunlit options with almost identical travel time:
    //   Hilly corridor (0->1->3): 100m @ 8% climb (~105.7s) + 100m flat (80s) = ~185.7s, 8m climb
    //   Flat corridor  (0->2->3): 116.5m flat + 116.5m flat = ~186.4s, 0m climb
    // Gentle climb tie-breaker picks the flat corridor as the primary route.
    const tiePack: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.71, lon: -9.137 }, // 0 origin
        { lat: 38.7115, lon: -9.138 }, // 1 hilly mid
        { lat: 38.7115, lon: -9.136 }, // 2 flat mid
        { lat: 38.713, lon: -9.137 }, // 3 destination
      ],
      segments: [
        {
          startNode: 0,
          endNode: 1,
          lengthMeters: 100,
          hasDualSidewalks: true,
          elevationGainMeters: 8,
          elevationLossMeters: 0,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 1,
          endNode: 3,
          lengthMeters: 100,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 0,
          endNode: 2,
          lengthMeters: 116.5,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 2,
          endNode: 3,
          lengthMeters: 116.5,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
      ],
    };

    const tiePlanner = createWalkPlanner(encodeCityPack(tiePack));
    const tiePlan = tiePlanner.planSunnyRoutes({
      origin: { lat: 38.71, lon: -9.137 },
      destination: { lat: 38.713, lon: -9.137 },
      departureTimestampMs: LISBON_MORNING_MS,
    });

    expect(tiePlan.candidates[0].steps.map((s) => s.segmentId)).toEqual([2, 3]);

    // Part B: Flat corridor is shaded (80s Shade Stretch), hilly corridor is 100% Sunlit (10m climb).
    // Default mode must NOT sacrifice direct sun to avoid the climb.
    const sunVsClimbPack: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.71, lon: -9.137 }, // 0 origin
        { lat: 38.7115, lon: -9.138 }, // 1 sunlit hilly mid
        { lat: 38.7115, lon: -9.136 }, // 2 shaded flat mid
        { lat: 38.713, lon: -9.137 }, // 3 destination
      ],
      segments: [
        {
          startNode: 0,
          endNode: 1,
          lengthMeters: 100,
          hasDualSidewalks: true,
          elevationGainMeters: 10,
          elevationLossMeters: 0,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 1,
          endNode: 3,
          lengthMeters: 100,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 0,
          endNode: 2,
          lengthMeters: 100,
          hasDualSidewalks: false,
          leftHorizonDeg: uniformHorizons(72, 85),
          rightHorizonDeg: uniformHorizons(72, 85),
        },
        {
          startNode: 2,
          endNode: 3,
          lengthMeters: 100,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
      ],
    };

    const sunVsClimbPlanner = createWalkPlanner(encodeCityPack(sunVsClimbPack));
    const sunVsClimbPlan = sunVsClimbPlanner.planSunnyRoutes({
      origin: { lat: 38.71, lon: -9.137 },
      destination: { lat: 38.713, lon: -9.137 },
      departureTimestampMs: LISBON_MORNING_MS,
    });

    const maxSun =
      sunVsClimbPlan.candidates[sunVsClimbPlan.candidates.length - 1];
    expect(maxSun.sunlitPercent).toBe(100);
    expect(maxSun.steps.map((s) => s.segmentId)).toEqual([0, 1]);
  });

  it('hard-excludes mapped stairs and heavily penalizes slopes above 10% when Avoid stairs & steep climbs is enabled', () => {
    // Three corridors from 0 to 4:
    // - Corridor A (stairs shortcut): 0 -> 1 -> 4 (40m stairs with 5m climb + 40m flat, 100% Sunlit)
    // - Corridor B (steep >10% slope, no stairs): 0 -> 2 -> 4 (100m with 15m climb = 15% slope + 100m flat, 100% Sunlit)
    // - Corridor C (gentle <=10% detour): 0 -> 3 -> 4 (220m with 15m climb = 6.8% slope + 220m flat, 100% Sunlit)
    const packInput: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.71, lon: -9.137 }, // 0 origin
        { lat: 38.711, lon: -9.137 }, // 1 stairs mid
        { lat: 38.711, lon: -9.136 }, // 2 steep 15% mid
        { lat: 38.711, lon: -9.135 }, // 3 gentle 6.8% detour mid
        { lat: 38.713, lon: -9.137 }, // 4 destination
      ],
      segments: [
        // Corridor A: stairs shortcut
        {
          startNode: 0,
          endNode: 1,
          lengthMeters: 40,
          hasDualSidewalks: false,
          isStairs: true,
          elevationGainMeters: 5,
          elevationLossMeters: 0,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 1,
          endNode: 4,
          lengthMeters: 40,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        // Corridor B: steep 15% slope (no stairs)
        {
          startNode: 0,
          endNode: 2,
          lengthMeters: 100,
          hasDualSidewalks: true,
          isStairs: false,
          elevationGainMeters: 15,
          elevationLossMeters: 0,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 2,
          endNode: 4,
          lengthMeters: 100,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        // Corridor C: gentle 6.8% detour (longer, no stairs, <=10% slope)
        {
          startNode: 0,
          endNode: 3,
          lengthMeters: 220,
          hasDualSidewalks: true,
          isStairs: false,
          elevationGainMeters: 15,
          elevationLossMeters: 0,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
        {
          startNode: 3,
          endNode: 4,
          lengthMeters: 220,
          hasDualSidewalks: true,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
      ],
    };

    const planner = createWalkPlanner(encodeCityPack(packInput));

    // Default mode: uses the fast stairs shortcut
    const defaultPlan = planner.planSunnyRoutes({
      origin: { lat: 38.71, lon: -9.137 },
      destination: { lat: 38.713, lon: -9.137 },
      departureTimestampMs: LISBON_MORNING_MS,
    });
    expect(defaultPlan.candidates[0].steps.map((s) => s.segmentId)).toEqual([
      0, 1,
    ]);

    // Toggle ON: excludes stairs AND detours around the 15% slope to the gentle 6.8% corridor
    const easyPlan = planner.planSunnyRoutes({
      origin: { lat: 38.71, lon: -9.137 },
      destination: { lat: 38.713, lon: -9.137 },
      departureTimestampMs: LISBON_MORNING_MS,
      avoidStairsAndSteepClimbs: true,
    });
    expect(easyPlan.candidates.length).toBeGreaterThanOrEqual(1);
    expect(easyPlan.candidates[0].steps.map((s) => s.segmentId)).toEqual([
      4, 5,
    ]);
    for (const candidate of easyPlan.candidates) {
      expect(candidate.steps.some((s) => s.isStairs)).toBe(false);
    }

    // Hard-exclusion check: if stairs are the ONLY route, return zero candidates
    const stairsOnlyPack: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.71, lon: -9.137 },
        { lat: 38.711, lon: -9.137 },
      ],
      segments: [
        {
          startNode: 0,
          endNode: 1,
          lengthMeters: 50,
          hasDualSidewalks: false,
          isStairs: true,
          elevationGainMeters: 8,
          elevationLossMeters: 0,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
      ],
    };
    const stairsOnlyPlanner = createWalkPlanner(encodeCityPack(stairsOnlyPack));
    expect(
      stairsOnlyPlanner.planSunnyRoutes({
        origin: { lat: 38.71, lon: -9.137 },
        destination: { lat: 38.711, lon: -9.137 },
        departureTimestampMs: LISBON_MORNING_MS,
        avoidStairsAndSteepClimbs: true,
      }).candidates,
    ).toEqual([]);

    // Penalty-not-exclusion check: if a >10% non-stair slope is the ONLY route, it is still returned
    const steepOnlyPack: CityPackInput = {
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: 38.7117, lon: -9.1369 },
      nodes: [
        { lat: 38.71, lon: -9.137 },
        { lat: 38.711, lon: -9.137 },
      ],
      segments: [
        {
          startNode: 0,
          endNode: 1,
          lengthMeters: 100,
          hasDualSidewalks: true,
          isStairs: false,
          elevationGainMeters: 15,
          elevationLossMeters: 0,
          leftHorizonDeg: uniformHorizons(72, 0),
          rightHorizonDeg: uniformHorizons(72, 0),
        },
      ],
    };
    const steepOnlyPlanner = createWalkPlanner(encodeCityPack(steepOnlyPack));
    expect(
      steepOnlyPlanner.planSunnyRoutes({
        origin: { lat: 38.71, lon: -9.137 },
        destination: { lat: 38.711, lon: -9.137 },
        departureTimestampMs: LISBON_MORNING_MS,
        avoidStairsAndSteepClimbs: true,
      }).candidates,
    ).toHaveLength(1);
  });
});
