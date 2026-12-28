import type { StreetSegmentGeometry } from '../city-pack/format';

export const WALKING_SPEED_KMH = 4.5;
export const WALKING_SPEED_MPS = WALKING_SPEED_KMH / 3.6; // 1.25 m/s

const TOBLER_DECAY = 3.5;
const TOBLER_OPTIMAL_GRADE = 0.05;
const MAX_CLAMPED_GRADE = 1.0;
const MIN_WALKING_SPEED_MPS = 0.25;
/** Fastest possible Tobler downhill walking speed (at -5% grade). */
export const MAX_WALKING_SPEED_MPS =
  WALKING_SPEED_MPS * Math.exp(TOBLER_DECAY * TOBLER_OPTIMAL_GRADE);
const UNDULATING_CLIMB_SECONDS_PER_METER = 3.5;
const STAIRS_UPHILL_PACE_FACTOR = 1.35;
const STAIRS_DOWNHILL_PACE_FACTOR = 1.2;

/**
 * Gentle climb tie-breaker in default mode: adds 0.5 equivalent seconds per
 * meter of uphill climb so flatter Street Segments win ties among equally
 * Sunlit options without ever trading away direct sunlight.
 */
export const DEFAULT_CLIMB_TIEBREAKER_SECONDS_PER_METER = 0.5;
export const STEEP_SLOPE_THRESHOLD = 0.1; // 10% grade
const STEEP_SLOPE_BASE_MULTIPLIER = 4;
const STEEP_SLOPE_EXCESS_MULTIPLIER = 40;

export interface WalkPreferences {
  avoidStairsAndSteepClimbs?: boolean;
}

export type SegmentDirection = 'forward' | 'reverse';

export interface DirectedSegmentMetrics {
  lengthMeters: number;
  climbMeters: number;
  descentMeters: number;
  isStairs: boolean;
  /** Steepest directional slope ratio: max(climb, descent) / length */
  maxSlope: number;
  durationSeconds: number;
}

/**
 * Estimates pedestrian walking time around the 4.5 km/h flat base pace using
 * a Tobler-calibrated slope curve plus a slowdown factor for mapped stairs.
 */
export function estimateSegmentDurationSeconds(
  lengthMeters: number,
  climbMeters: number,
  descentMeters: number,
  isStairs: boolean,
): number {
  if (lengthMeters <= 0) {
    return 0;
  }

  const rawNetGrade = (climbMeters - descentMeters) / lengthMeters;
  const netGrade = Math.max(
    -MAX_CLAMPED_GRADE,
    Math.min(MAX_CLAMPED_GRADE, rawNetGrade),
  );

  // Calibrated so flat ground (netGrade === 0) yields exactly WALKING_SPEED_MPS (4.5 km/h).
  const exponent =
    TOBLER_DECAY * TOBLER_OPTIMAL_GRADE -
    TOBLER_DECAY * Math.abs(netGrade + TOBLER_OPTIMAL_GRADE);
  const speedMps = Math.max(
    MIN_WALKING_SPEED_MPS,
    WALKING_SPEED_MPS * Math.exp(exponent),
  );

  let durationSeconds = lengthMeters / speedMps;

  // Account for rolling segments that both climb and descend within one Street Segment.
  const undulatingClimb = Math.min(climbMeters, descentMeters);
  if (undulatingClimb > 0) {
    durationSeconds += undulatingClimb * UNDULATING_CLIMB_SECONDS_PER_METER;
  }

  if (isStairs) {
    const stairsFactor =
      climbMeters >= descentMeters
        ? STAIRS_UPHILL_PACE_FACTOR
        : STAIRS_DOWNHILL_PACE_FACTOR;
    durationSeconds *= stairsFactor;
  }

  return durationSeconds;
}

export function computeDirectedSegmentMetrics(
  segment: StreetSegmentGeometry,
  direction: SegmentDirection,
): DirectedSegmentMetrics {
  const climbMeters =
    direction === 'forward'
      ? segment.elevationGainMeters
      : segment.elevationLossMeters;
  const descentMeters =
    direction === 'forward'
      ? segment.elevationLossMeters
      : segment.elevationGainMeters;

  const lengthMeters = segment.lengthMeters;
  const maxSlope =
    lengthMeters > 0 ? Math.max(climbMeters, descentMeters) / lengthMeters : 0;

  return {
    lengthMeters,
    climbMeters,
    descentMeters,
    isStairs: segment.isStairs,
    maxSlope,
    durationSeconds: estimateSegmentDurationSeconds(
      lengthMeters,
      climbMeters,
      descentMeters,
      segment.isStairs,
    ),
  };
}

/**
 * Returns false when a Street Segment is excluded by the walker's preferences
 * (e.g. mapped stairs when "Avoid stairs & steep climbs" is enabled).
 * Reusable by both Sunny Routes and Sun Loops.
 */
export function isSegmentAllowed(
  segment: Pick<DirectedSegmentMetrics, 'isStairs'>,
  preferences: WalkPreferences = {},
): boolean {
  if (preferences.avoidStairsAndSteepClimbs && segment.isStairs) {
    return false;
  }
  return true;
}

/**
 * Returns additional routing cost (in equivalent seconds) for terrain effort.
 * In default mode, climbs act only as a gentle tie-breaker.
 * When "Avoid stairs & steep climbs" is enabled, slopes above 10% incur a heavy penalty.
 * Reusable by both Sunny Routes and Sun Loops.
 */
export function computeTerrainPenaltySeconds(
  metrics: Pick<
    DirectedSegmentMetrics,
    'climbMeters' | 'maxSlope' | 'durationSeconds'
  >,
  preferences: WalkPreferences = {},
): number {
  let penalty =
    metrics.climbMeters * DEFAULT_CLIMB_TIEBREAKER_SECONDS_PER_METER;

  if (
    preferences.avoidStairsAndSteepClimbs &&
    metrics.maxSlope > STEEP_SLOPE_THRESHOLD
  ) {
    const excessSlope = metrics.maxSlope - STEEP_SLOPE_THRESHOLD;
    penalty +=
      metrics.durationSeconds *
      (STEEP_SLOPE_BASE_MULTIPLIER +
        excessSlope * STEEP_SLOPE_EXCESS_MULTIPLIER);
  }

  return penalty;
}
