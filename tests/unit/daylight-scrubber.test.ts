import { describe, expect, it } from 'vitest';
import {
  encodeCityPack,
  type CityPackInput,
  type GeoPoint,
  type StreetSegmentInput,
} from '../../src/city-pack/format';
import {
  createWalkPlanner,
  MIN_SUNLIT_ELEVATION_DEG,
} from '../../src/planner/walk-planner';
import { createPlannerWorkerHandler } from '../../src/planner/worker-protocol';

// Lisbon equinox 2025-03-20:
// Pre-dawn: 05:00 UTC (elevation < 0 deg)
// Midday:   12:30 UTC (elevation ~51 deg)
// Post-sunset (< 3 deg): 18:30 UTC (elevation ~1 deg) and 21:00 UTC (night)
const LISBON_PRE_DAWN_MS = Date.parse('2025-03-20T05:00:00Z');
const LISBON_MIDDAY_MS = Date.parse('2025-03-20T12:30:00Z');
const LISBON_POST_SUNSET_MS = Date.parse('2025-03-20T18:30:00Z');

function uniformHorizons(bins: number, angleDeg: number): number[] {
  return Array.from({ length: bins }, () => angleDeg);
}

function buildTestPack(segments: StreetSegmentInput[]): ArrayBuffer {
  const input: CityPackInput = {
    azimuthBins: 72,
    sampleHeightCm: 160,
    center: { lat: 38.7117, lon: -9.1369 },
    nodes: [
      { lat: 38.711, lon: -9.137 },
      { lat: 38.712, lon: -9.137 },
      { lat: 38.712, lon: -9.136 },
      { lat: 38.711, lon: -9.136 },
    ],
    segments,
  };
  return encodeCityPack(input);
}

describe('Walk Planner daylight timeline seam', () => {
  it('computes today 3-degree sunrise and sunset boundaries, daylight phase, first sunlit time, and neighbourhood sun samples', () => {
    const packBuffer = buildTestPack([
      {
        // Open street: sunlit as soon as elevation >= 3 deg (horizon 2 deg)
        startNode: 0,
        endNode: 1,
        lengthMeters: 100,
        hasDualSidewalks: true,
        leftHorizonDeg: uniformHorizons(72, 2),
        rightHorizonDeg: uniformHorizons(72, 2),
      },
      {
        // Medium canyon: sunlit only when elevation > 25 deg
        startNode: 1,
        endNode: 2,
        lengthMeters: 100,
        hasDualSidewalks: true,
        leftHorizonDeg: uniformHorizons(72, 25),
        rightHorizonDeg: uniformHorizons(72, 25),
      },
      {
        // Deep canyon: always shaded (horizon 85 deg)
        startNode: 2,
        endNode: 3,
        lengthMeters: 100,
        hasDualSidewalks: false,
        leftHorizonDeg: uniformHorizons(72, 85),
        rightHorizonDeg: uniformHorizons(72, 85),
      },
    ]);

    const planner = createWalkPlanner(packBuffer);

    const midday = planner.getDaylightTimeline(LISBON_MIDDAY_MS);
    expect(midday.phase).toBe('daylight');
    expect(midday.sunriseTimestampMs).not.toBeNull();
    expect(midday.sunsetTimestampMs).not.toBeNull();
    expect(midday.sunriseTimestampMs!).toBeLessThan(LISBON_MIDDAY_MS);
    expect(midday.sunsetTimestampMs!).toBeGreaterThan(LISBON_MIDDAY_MS);

    // At sunrise cutoff, solar elevation is >= 3 deg; 1 minute before it is < 3 deg
    expect(
      planner.evaluateSunMap(midday.sunriseTimestampMs!).solarElevationDeg,
    ).toBeGreaterThanOrEqual(MIN_SUNLIT_ELEVATION_DEG);
    expect(
      planner.evaluateSunMap(midday.sunriseTimestampMs! - 60_000)
        .solarElevationDeg,
    ).toBeLessThan(MIN_SUNLIT_ELEVATION_DEG);

    // At sunset cutoff, solar elevation has dropped below 3 deg; 1 minute before it is >= 3 deg
    expect(
      planner.evaluateSunMap(midday.sunsetTimestampMs!).solarElevationDeg,
    ).toBeLessThan(MIN_SUNLIT_ELEVATION_DEG);
    expect(
      planner.evaluateSunMap(midday.sunsetTimestampMs! - 60_000)
        .solarElevationDeg,
    ).toBeGreaterThanOrEqual(MIN_SUNLIT_ELEVATION_DEG);

    // Neighbourhood sun samples span today's daylight and reflect higher midday sun than early morning
    expect(midday.samples.length).toBeGreaterThanOrEqual(20);
    expect(midday.samples[0].timestampMs).toBe(midday.sunriseTimestampMs);
    expect(midday.samples[midday.samples.length - 1].timestampMs).toBe(
      midday.sunsetTimestampMs,
    );
    const peakFraction = Math.max(
      ...midday.samples.map((s) => s.sunlitFraction),
    );
    expect(peakFraction).toBeCloseTo(2 / 3, 2);

    // Pre-dawn phase snaps firstSunlitTimestampMs to a sunlit slot today
    const preDawn = planner.getDaylightTimeline(LISBON_PRE_DAWN_MS);
    expect(preDawn.phase).toBe('pre-dawn');
    expect(preDawn.firstSunlitTimestampMs).not.toBeNull();
    expect(preDawn.firstSunlitTimestampMs!).toBeGreaterThanOrEqual(
      preDawn.sunriseTimestampMs!,
    );
    expect(preDawn.firstSunlitTimestampMs!).toBeLessThan(
      preDawn.sunsetTimestampMs!,
    );
    const firstSunlitSnapshot = planner.evaluateSunMap(
      preDawn.firstSunlitTimestampMs!,
    );
    expect(firstSunlitSnapshot.segments.some((s) => s.sunlit)).toBe(true);

    // Post-sunset phase reports post-sunset while preserving today's daylight samples
    const postSunset = planner.getDaylightTimeline(LISBON_POST_SUNSET_MS);
    expect(postSunset.phase).toBe('post-sunset');
    expect(postSunset.sunriseTimestampMs).toBe(midday.sunriseTimestampMs);
    expect(postSunset.sunsetTimestampMs).toBe(midday.sunsetTimestampMs);
    expect(postSunset.samples.length).toBe(midday.samples.length);

    // Lisbon summer DST (UTC+1): 23:30 UTC on June 20 is 00:30 local on June 21 (pre-dawn)
    const summerLocalPastMidnightMs = Date.parse('2025-06-20T23:30:00Z');
    const summerPreDawn = planner.getDaylightTimeline(
      summerLocalPastMidnightMs,
    );
    expect(summerPreDawn.phase).toBe('pre-dawn');
    expect(summerPreDawn.sunriseTimestampMs!).toBeGreaterThan(
      summerLocalPastMidnightMs,
    );

    // Worker protocol supports get-daylight-timeline
    const handleMessage = createPlannerWorkerHandler();
    const loaded = handleMessage({ id: 1, type: 'load-pack', packBuffer });
    expect(loaded.ok).toBe(true);
    const response = handleMessage({
      id: 2,
      type: 'get-daylight-timeline',
      referenceTimestampMs: LISBON_MIDDAY_MS,
    });
    expect(response.ok).toBe(true);
    if (response.ok && response.type === 'daylight-timeline') {
      expect(response.timeline.phase).toBe('daylight');
      expect(response.timeline.sunsetTimestampMs).toBe(
        midday.sunsetTimestampMs,
      );
    }
  });

  it('scores post-sunset minutes as Shade and flags sunset-crossing Sunny Routes', () => {
    // Two 750m open segments (600s = 10 min each at 4.5 km/h => 20 min total)
    const packBuffer = buildTestPack([
      {
        startNode: 0,
        endNode: 1,
        lengthMeters: 750,
        hasDualSidewalks: true,
        leftHorizonDeg: uniformHorizons(72, 0),
        rightHorizonDeg: uniformHorizons(72, 0),
      },
      {
        startNode: 1,
        endNode: 2,
        lengthMeters: 750,
        hasDualSidewalks: true,
        leftHorizonDeg: uniformHorizons(72, 0),
        rightHorizonDeg: uniformHorizons(72, 0),
      },
    ]);

    const planner = createWalkPlanner(packBuffer);
    const { sunsetTimestampMs } = planner.getDaylightTimeline(LISBON_MIDDAY_MS);
    expect(sunsetTimestampMs).not.toBeNull();

    // Depart 10 minutes before the 3-degree sunset for a 20-minute walk
    const preSunsetDepartureMs = sunsetTimestampMs! - 10 * 60_000;
    const crossingPlan = planner.planSunnyRoutes({
      origin: { lat: 38.711, lon: -9.137 },
      destination: { lat: 38.712, lon: -9.136 },
      departureTimestampMs: preSunsetDepartureMs,
    });

    expect(crossingPlan.candidates.length).toBeGreaterThanOrEqual(1);
    const crossing = crossingPlan.candidates[0];
    expect(crossing.durationSeconds).toBeCloseTo(1200, 0);
    expect(crossing.crossesSunset).toBe(true);
    expect(crossing.sunsetTimestampMs).toBe(sunsetTimestampMs);
    expect(crossing.postSunsetSeconds).toBeCloseTo(600, 0);
    expect(crossing.sunlitPercent).toBeGreaterThanOrEqual(45);
    expect(crossing.sunlitPercent).toBeLessThanOrEqual(55);

    // Same walk at midday does not cross sunset and is 100% Sunlit
    const middayPlan = planner.planSunnyRoutes({
      origin: { lat: 38.711, lon: -9.137 },
      destination: { lat: 38.712, lon: -9.136 },
      departureTimestampMs: LISBON_MIDDAY_MS,
    });
    const middayWalk = middayPlan.candidates[0];
    expect(middayWalk.crossesSunset).toBe(false);
    expect(middayWalk.postSunsetSeconds).toBe(0);
    expect(middayWalk.sunlitPercent).toBe(100);

    // Departing after the 3-degree sunset scores 0% Sunlit and does not flag mid-walk sunset crossing
    const afterSunsetPlan = planner.planSunnyRoutes({
      origin: { lat: 38.711, lon: -9.137 },
      destination: { lat: 38.712, lon: -9.136 },
      departureTimestampMs: sunsetTimestampMs! + 5 * 60_000,
    });
    const afterSunsetWalk = afterSunsetPlan.candidates[0];
    expect(afterSunsetWalk.crossesSunset).toBe(false);
    expect(afterSunsetWalk.sunlitPercent).toBe(0);
    expect(afterSunsetWalk.postSunsetSeconds).toBeCloseTo(1200, 0);
  });

  it('caps Sun Loop duration at the 3-degree sunset when capAtSunset is requested so the walker finishes before dusk', () => {
    // 9x9 open Lisbon grid (~100m blocks, 2 deg horizon)
    const size = 9;
    const blockMeters = 100;
    const centerLat = 38.7117;
    const centerLon = -9.1369;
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
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (r + 1 < size) {
          segments.push({
            startNode: nodeIdx(r, c),
            endNode: nodeIdx(r + 1, c),
            lengthMeters: blockMeters,
            hasDualSidewalks: true,
            leftHorizonDeg: uniformHorizons(72, 2),
            rightHorizonDeg: uniformHorizons(72, 2),
          });
        }
        if (c + 1 < size) {
          segments.push({
            startNode: nodeIdx(r, c),
            endNode: nodeIdx(r, c + 1),
            lengthMeters: blockMeters,
            hasDualSidewalks: true,
            leftHorizonDeg: uniformHorizons(72, 2),
            rightHorizonDeg: uniformHorizons(72, 2),
          });
        }
      }
    }

    const packBuffer = encodeCityPack({
      azimuthBins: 72,
      sampleHeightCm: 160,
      center: { lat: centerLat, lon: centerLon },
      nodes,
      segments,
    });

    const planner = createWalkPlanner(packBuffer);
    const { sunsetTimestampMs } = planner.getDaylightTimeline(LISBON_MIDDAY_MS);
    expect(sunsetTimestampMs).not.toBeNull();

    // 18 minutes before 3-degree sunset, request a 30-minute Sun Loop
    const remainingDaylightSeconds = 18 * 60;
    const departureTimestampMs =
      sunsetTimestampMs! - remainingDaylightSeconds * 1000;

    const uncappedPlan = planner.planSunLoops({
      origin: { lat: centerLat, lon: centerLon },
      targetDurationMinutes: 30,
      departureTimestampMs,
    });
    expect(uncappedPlan.cappedAtSunset).toBe(false);
    expect(uncappedPlan.candidates.length).toBeGreaterThanOrEqual(2);
    for (const candidate of uncappedPlan.candidates) {
      expect(candidate.crossesSunset).toBe(true);
      expect(candidate.postSunsetSeconds).toBeGreaterThan(0);
      expect(candidate.sunlitPercent).toBeLessThan(80);
    }

    // With capAtSunset: true ("Until sunset"), duration is capped <= remainingDaylightSeconds
    const cappedPlan = planner.planSunLoops({
      origin: { lat: centerLat, lon: centerLon },
      targetDurationMinutes: 30,
      departureTimestampMs,
      capAtSunset: true,
    });
    expect(cappedPlan.cappedAtSunset).toBe(true);
    expect(cappedPlan.maxDurationSeconds).toBeLessThanOrEqual(
      remainingDaylightSeconds,
    );
    expect(cappedPlan.candidates.length).toBeGreaterThanOrEqual(2);
    for (const candidate of cappedPlan.candidates) {
      expect(candidate.durationSeconds).toBeLessThanOrEqual(
        remainingDaylightSeconds,
      );
      expect(candidate.crossesSunset).toBe(false);
      expect(candidate.postSunsetSeconds).toBe(0);
      expect(candidate.sunlitPercent).toBe(100);
    }

    // After sunset with capAtSunset: true returns zero candidates
    const afterSunsetCapped = planner.planSunLoops({
      origin: { lat: centerLat, lon: centerLon },
      targetDurationMinutes: 30,
      departureTimestampMs: sunsetTimestampMs! + 10 * 60_000,
      capAtSunset: true,
    });
    expect(afterSunsetCapped.cappedAtSunset).toBe(true);
    expect(afterSunsetCapped.maxDurationSeconds).toBe(0);
    expect(afterSunsetCapped.candidates).toEqual([]);
  });
});
