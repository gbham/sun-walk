import {
  decodeCityPack,
  decodeHorizonByte,
  extractSegmentGeometries,
  type CityPack,
  type GeoPoint,
  type StreetSegmentGeometry,
} from '../city-pack/format';
import { computeSolarPosition } from './solar';

export const MIN_SUNLIT_ELEVATION_DEG = 3;

export type SunnySide = 'left' | 'right' | 'both' | 'none';

export interface StreetSegmentSunState {
  segmentId: number;
  sunlit: boolean;
  sunnySide: SunnySide;
}

export interface SunMapSnapshot {
  timestampMs: number;
  solarAzimuthDeg: number;
  solarElevationDeg: number;
  segments: StreetSegmentSunState[];
}

export interface CityPackInfo {
  version: number;
  azimuthBins: number;
  sampleHeightCm: number;
  center: GeoPoint;
  segmentCount: number;
  segments: StreetSegmentGeometry[];
}

export interface WalkPlanner {
  getPackInfo(): CityPackInfo;
  evaluateStreetSegment(
    segmentId: number,
    timestampMs: number,
  ): StreetSegmentSunState;
  evaluateSunMap(timestampMs: number): SunMapSnapshot;
}

function azimuthToBin(azimuthDeg: number, azimuthBins: number): number {
  const normalized = ((azimuthDeg % 360) + 360) % 360;
  return Math.floor((normalized / 360) * azimuthBins) % azimuthBins;
}

function evaluateSegmentAtSolar(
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

export function createWalkPlanner(packBuffer: ArrayBuffer): WalkPlanner {
  const pack = decodeCityPack(packBuffer);
  const segmentsGeometry = extractSegmentGeometries(pack);

  return {
    getPackInfo(): CityPackInfo {
      return {
        version: pack.version,
        azimuthBins: pack.azimuthBins,
        sampleHeightCm: pack.sampleHeightCm,
        center: pack.center,
        segmentCount: pack.segmentCount,
        segments: segmentsGeometry,
      };
    },

    evaluateStreetSegment(
      segmentId: number,
      timestampMs: number,
    ): StreetSegmentSunState {
      if (segmentId < 0 || segmentId >= pack.segmentCount) {
        throw new RangeError(`Unknown segmentId: ${segmentId}`);
      }
      const { azimuthDeg, elevationDeg } = computeSolarPosition(
        timestampMs,
        pack.center.lat,
        pack.center.lon,
      );
      const binIndex = azimuthToBin(azimuthDeg, pack.azimuthBins);
      return evaluateSegmentAtSolar(pack, segmentId, binIndex, elevationDeg);
    },

    evaluateSunMap(timestampMs: number): SunMapSnapshot {
      const { azimuthDeg, elevationDeg } = computeSolarPosition(
        timestampMs,
        pack.center.lat,
        pack.center.lon,
      );
      const binIndex = azimuthToBin(azimuthDeg, pack.azimuthBins);
      const segments: StreetSegmentSunState[] = new Array(pack.segmentCount);
      for (let i = 0; i < pack.segmentCount; i++) {
        segments[i] = evaluateSegmentAtSolar(pack, i, binIndex, elevationDeg);
      }

      return {
        timestampMs,
        solarAzimuthDeg: azimuthDeg,
        solarElevationDeg: elevationDeg,
        segments,
      };
    },
  };
}
