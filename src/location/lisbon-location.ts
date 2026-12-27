import type { GeoPoint } from '../city-pack/format';

export const LISBON_CENTER: GeoPoint = {
  lat: 38.7117,
  lon: -9.1369,
};

export const LISBON_BOUNDS = {
  minLat: 38.68,
  maxLat: 38.8,
  minLon: -9.24,
  maxLon: -9.08,
} as const;

export type LocationFallbackReason =
  | 'out-of-lisbon'
  | 'permission-denied'
  | 'unavailable';

export function isWithinLisbonBounds(point: GeoPoint): boolean {
  return (
    point.lat >= LISBON_BOUNDS.minLat &&
    point.lat <= LISBON_BOUNDS.maxLat &&
    point.lon >= LISBON_BOUNDS.minLon &&
    point.lon <= LISBON_BOUNDS.maxLon
  );
}

const FALLBACK_PREFIX: Record<LocationFallbackReason, string> = {
  'out-of-lisbon': 'You appear to be outside Lisbon.',
  'permission-denied': 'Location permission denied.',
  unavailable: 'Location unavailable.',
};

const FALLBACK_SUFFIX =
  'Exploring central Lisbon — tap the map to inspect Street Segments and plan Sun Walks.';

export function getLocationFallbackMessage(
  reason: LocationFallbackReason,
): string {
  return `${FALLBACK_PREFIX[reason]} ${FALLBACK_SUFFIX}`;
}
