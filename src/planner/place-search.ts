import type {
  CityPack,
  GeoPoint,
  PlaceCategory,
  PlaceEntry,
  StreetSegmentGeometry,
} from '../city-pack/format';
import {
  azimuthToBin,
  evaluateSegmentAtSolar,
  findNearestStreetSegment,
  MIN_SUNLIT_ELEVATION_DEG,
} from './segment-sun';
import { computeSolarPosition } from './solar';
import type { SegmentSpatialIndex } from './spatial-index';

export interface PlaceSearchRequest {
  query: string;
  near?: GeoPoint;
  limit?: number;
}

export interface PlaceSearchResult {
  name: string;
  category: PlaceCategory;
  lat: number;
  lon: number;
  distanceMeters?: number;
}

export type SuggestionPlaceCategory = 'miradouro' | 'square';

export interface SunlitSuggestionsRequest {
  near: GeoPoint;
  timestampMs: number;
  maxDistanceMeters?: number;
  limit?: number;
}

export interface SunlitPlaceSuggestion {
  name: string;
  category: SuggestionPlaceCategory;
  lat: number;
  lon: number;
  distanceMeters: number;
  sunlit: true;
}

const DEFAULT_SEARCH_LIMIT = 8;
const DEFAULT_SUGGESTIONS_LIMIT = 5;
const DEFAULT_MAX_SUGGESTION_DISTANCE_METERS = 1500;
const METERS_PER_DEG_LAT = 111_320;

export function approxDistanceMeters(a: GeoPoint, b: GeoPoint): number {
  const cosLat = Math.cos(((a.lat + b.lat) * 0.5 * Math.PI) / 180);
  const dy = (a.lat - b.lat) * METERS_PER_DEG_LAT;
  const dx = (a.lon - b.lon) * METERS_PER_DEG_LAT * cosLat;
  return Math.hypot(dx, dy);
}

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function scoreMatch(normalizedName: string, normalizedQuery: string): number {
  if (normalizedName === normalizedQuery) return 0;
  if (normalizedName.startsWith(normalizedQuery)) return 1;
  if (` ${normalizedName}`.includes(` ${normalizedQuery}`)) return 2;
  return 3;
}

export function searchPlacesInGazetteer(
  places: readonly PlaceEntry[],
  request: PlaceSearchRequest,
): PlaceSearchResult[] {
  const normalizedQuery = normalizeText(request.query);
  if (!normalizedQuery) return [];

  const tokens = normalizedQuery.split(' ');
  const limit = request.limit ?? DEFAULT_SEARCH_LIMIT;
  const scored: Array<{ rank: number; result: PlaceSearchResult }> = [];

  for (const place of places) {
    const normalizedName = normalizeText(place.name);
    const haystack = `${normalizedName} ${place.category}`;
    if (!tokens.every((token) => haystack.includes(token))) continue;

    const result: PlaceSearchResult = {
      name: place.name,
      category: place.category,
      lat: place.lat,
      lon: place.lon,
    };
    if (request.near) {
      result.distanceMeters = Math.round(
        approxDistanceMeters(request.near, place),
      );
    }

    scored.push({
      rank: scoreMatch(normalizedName, normalizedQuery),
      result,
    });
  }

  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (
      a.result.distanceMeters !== undefined &&
      b.result.distanceMeters !== undefined &&
      a.result.distanceMeters !== b.result.distanceMeters
    ) {
      return a.result.distanceMeters - b.result.distanceMeters;
    }
    return a.result.name.localeCompare(b.result.name);
  });

  return scored.slice(0, limit).map((item) => item.result);
}

function isSuggestionCategory(
  category: PlaceCategory,
): category is SuggestionPlaceCategory {
  return category === 'miradouro' || category === 'square';
}

export function suggestSunlitPlacesInPack(
  pack: CityPack,
  segments: readonly StreetSegmentGeometry[],
  request: SunlitSuggestionsRequest,
  spatialIndex?: SegmentSpatialIndex,
): SunlitPlaceSuggestion[] {
  const { azimuthDeg, elevationDeg } = computeSolarPosition(
    request.timestampMs,
    pack.center.lat,
    pack.center.lon,
  );
  if (elevationDeg < MIN_SUNLIT_ELEVATION_DEG || segments.length === 0) {
    return [];
  }

  const binIndex = azimuthToBin(azimuthDeg, pack.azimuthBins);
  const limit = request.limit ?? DEFAULT_SUGGESTIONS_LIMIT;
  const maxDistanceMeters =
    request.maxDistanceMeters ?? DEFAULT_MAX_SUGGESTION_DISTANCE_METERS;
  const suggestions: SunlitPlaceSuggestion[] = [];

  for (const place of pack.places) {
    if (!isSuggestionCategory(place.category)) continue;

    const distanceMeters = Math.round(approxDistanceMeters(request.near, place));
    if (distanceMeters > maxDistanceMeters) continue;

    const nearestSegmentId = findNearestStreetSegment(
      place,
      segments,
      spatialIndex,
    );
    if (nearestSegmentId === null) continue;

    const sunState = evaluateSegmentAtSolar(
      pack,
      nearestSegmentId,
      binIndex,
      elevationDeg,
    );
    if (!sunState.sunlit) continue;

    suggestions.push({
      name: place.name,
      category: place.category,
      lat: place.lat,
      lon: place.lon,
      distanceMeters,
      sunlit: true,
    });
  }

  suggestions.sort((a, b) => {
    if (a.distanceMeters !== b.distanceMeters) {
      return a.distanceMeters - b.distanceMeters;
    }
    return a.name.localeCompare(b.name);
  });

  return suggestions.slice(0, limit);
}
