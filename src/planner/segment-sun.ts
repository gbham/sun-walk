import {
  decodeHorizonByte,
  type CityPack,
  type GeoPoint,
  type StreetSegmentGeometry,
} from '../city-pack/format';

export const MIN_SUNLIT_ELEVATION_DEG = 3;

export type SunnySide = 'left' | 'right' | 'both' | 'none';

export interface StreetSegmentSunState {
  segmentId: number;
  sunlit: boolean;
  sunnySide: SunnySide;
}

export function hasSunnySideCue(
  hasDualSidewalks: boolean,
  sunnySide: SunnySide,
): sunnySide is 'left' | 'right' {
  return hasDualSidewalks && (sunnySide === 'left' || sunnySide === 'right');
}

export function azimuthToBin(azimuthDeg: number, azimuthBins: number): number {
  const normalized = ((azimuthDeg % 360) + 360) % 360;
  return Math.floor((normalized / 360) * azimuthBins) % azimuthBins;
}

export function evaluateSegmentAtSolar(
  pack: CityPack,
  segmentId: number,
  binIndex: number,
  solarElevationDeg: number,
): StreetSegmentSunState {
  if (solarElevationDeg < MIN_SUNLIT_ELEVATION_DEG) {
    return { segmentId, sunlit: false, sunnySide: 'none' };
  }

  const stride = pack.azimuthBins;
  const baseOffset = segmentId * 2 * stride;
  const leftHorizonDeg = decodeHorizonByte(pack.horizons[baseOffset + binIndex]);
  const rightHorizonDeg = decodeHorizonByte(
    pack.horizons[baseOffset + stride + binIndex],
  );

  const leftSunlit = solarElevationDeg > leftHorizonDeg;
  const rightSunlit = solarElevationDeg > rightHorizonDeg;

  let sunnySide: SunnySide;
  if (leftSunlit && rightSunlit) {
    sunnySide = 'both';
  } else if (leftSunlit) {
    sunnySide = 'left';
  } else if (rightSunlit) {
    sunnySide = 'right';
  } else {
    sunnySide = 'none';
  }

  return {
    segmentId,
    sunlit: sunnySide !== 'none',
    sunnySide,
  };
}

export function findNearestStreetSegment(
  point: GeoPoint,
  segments: readonly StreetSegmentGeometry[],
): number | null {
  if (segments.length === 0) return null;

  const cosLat = Math.cos((point.lat * Math.PI) / 180);
  let bestSegmentId = segments[0].segmentId;
  let bestDistSq = Number.POSITIVE_INFINITY;

  for (const segment of segments) {
    const ax = (segment.start.lon - point.lon) * cosLat;
    const ay = segment.start.lat - point.lat;
    const bx = (segment.end.lon - point.lon) * cosLat;
    const by = segment.end.lat - point.lat;

    const abx = bx - ax;
    const aby = by - ay;
    const abLenSq = abx * abx + aby * aby;

    let t = 0;
    if (abLenSq > 0) {
      t = Math.max(0, Math.min(1, -(ax * abx + ay * aby) / abLenSq));
    }

    const px = ax + t * abx;
    const py = ay + t * aby;
    const distSq = px * px + py * py;

    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestSegmentId = segment.segmentId;
    }
  }

  return bestSegmentId;
}
