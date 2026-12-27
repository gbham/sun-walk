import { decodeHorizonByte, type CityPack } from '../city-pack/format';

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
