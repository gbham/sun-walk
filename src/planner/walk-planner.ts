import {
  decodeCityPack,
  extractSegmentGeometries,
  type GeoPoint,
  type PlaceEntry,
  type StreetSegmentGeometry,
} from '../city-pack/format';
import { computeSolarPosition } from './solar';
import {
  computeDaylightTimeline,
  type DaylightPhase,
  type DaylightSample,
  type DaylightTimeline,
  type DaylightWindow,
} from './daylight';
import {
  azimuthToBin,
  evaluateSegmentAtSolar,
  MIN_SUNLIT_ELEVATION_DEG,
  type StreetSegmentSunState,
  type SunnySide,
} from './segment-sun';
import {
  searchPlacesInGazetteer,
  suggestSunlitPlacesInPack,
  type PlaceSearchRequest,
  type PlaceSearchResult,
  type SuggestionPlaceCategory,
  type SunlitPlaceSuggestion,
  type SunlitSuggestionsRequest,
} from './place-search';
import {
  buildRoutingGraph,
  planSunnyRoutesOnGraph,
  type SunnyRouteCandidate,
  type SunnyRoutePlan,
  type SunnyRouteProfile,
  type SunnyRouteRequest,
  type SunnyRouteStep,
  type WalkCandidate,
  type WalkPreferences,
} from './sunny-route';
import {
  planSunLoopsOnGraph,
  SUN_LOOP_PRESET_MINUTES,
  type CompassSector,
  type SunLoopCandidate,
  type SunLoopDurationMinutes,
  type SunLoopPlan,
  type SunLoopRequest,
} from './sun-loop';
import {
  replanWalkOnGraph,
  type ReplannedWalk,
  type ReplanReturnMode,
  type ReplanSunLoopRequest,
  type ReplanSunnyRouteRequest,
  type ReplanWalkRequest,
} from './replan';

export {
  MIN_SUNLIT_ELEVATION_DEG,
  SUN_LOOP_PRESET_MINUTES,
  type CompassSector,
  type DaylightPhase,
  type DaylightSample,
  type DaylightTimeline,
  type DaylightWindow,
  type PlaceSearchRequest,
  type PlaceSearchResult,
  type SuggestionPlaceCategory,
  type SunlitPlaceSuggestion,
  type SunlitSuggestionsRequest,
  type StreetSegmentSunState,
  type SunLoopCandidate,
  type SunLoopDurationMinutes,
  type SunLoopPlan,
  type SunLoopRequest,
  type ReplannedWalk,
  type ReplanReturnMode,
  type ReplanSunLoopRequest,
  type ReplanSunnyRouteRequest,
  type ReplanWalkRequest,
  type SunnyRouteCandidate,
  type SunnyRoutePlan,
  type SunnyRouteProfile,
  type SunnyRouteRequest,
  type SunnyRouteStep,
  type SunnySide,
  type WalkCandidate,
  type WalkPreferences,
};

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
  places: PlaceEntry[];
}

export interface WalkPlanner {
  getPackInfo(): CityPackInfo;
  getDaylightTimeline(referenceTimestampMs: number): DaylightTimeline;
  evaluateSunMap(timestampMs: number): SunMapSnapshot;
  planSunnyRoutes(request: SunnyRouteRequest): SunnyRoutePlan;
  planSunLoops(request: SunLoopRequest): SunLoopPlan;
  replanWalk(request: ReplanWalkRequest): ReplannedWalk;
  searchPlaces(request: PlaceSearchRequest): PlaceSearchResult[];
  suggestSunlitPlaces(
    request: SunlitSuggestionsRequest,
  ): SunlitPlaceSuggestion[];
}

export function createWalkPlanner(packBuffer: ArrayBuffer): WalkPlanner {
  const pack = decodeCityPack(packBuffer);
  const segmentsGeometry = extractSegmentGeometries(pack);
  const routingGraph = buildRoutingGraph(pack, segmentsGeometry);

  return {
    getPackInfo(): CityPackInfo {
      return {
        version: pack.version,
        azimuthBins: pack.azimuthBins,
        sampleHeightCm: pack.sampleHeightCm,
        center: pack.center,
        segmentCount: pack.segmentCount,
        segments: segmentsGeometry,
        places: pack.places,
      };
    },

    getDaylightTimeline(referenceTimestampMs: number): DaylightTimeline {
      return computeDaylightTimeline(pack, referenceTimestampMs);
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

    planSunnyRoutes(request: SunnyRouteRequest): SunnyRoutePlan {
      return planSunnyRoutesOnGraph(routingGraph, request);
    },

    planSunLoops(request: SunLoopRequest): SunLoopPlan {
      return planSunLoopsOnGraph(routingGraph, request);
    },

    replanWalk(request: ReplanWalkRequest): ReplannedWalk {
      return replanWalkOnGraph(routingGraph, request);
    },

    searchPlaces(request: PlaceSearchRequest): PlaceSearchResult[] {
      return searchPlacesInGazetteer(pack.places, request);
    },

    suggestSunlitPlaces(
      request: SunlitSuggestionsRequest,
    ): SunlitPlaceSuggestion[] {
      return suggestSunlitPlacesInPack(pack, segmentsGeometry, request);
    },
  };
}
