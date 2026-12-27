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

export function getLocationFallbackMessage(
  reason: LocationFallbackReason,
): string {
  switch (reason) {
    case 'out-of-lisbon':
      return 'You appear to be outside Lisbon. Exploring central Lisbon — tap the map to inspect Street Segments and plan Sun Walks.';
    case 'permission-denied':
      return 'Location permission denied. Exploring central Lisbon — tap the map to inspect Street Segments and plan Sun Walks.';
    case 'unavailable':
      return 'Location unavailable. Exploring central Lisbon — tap the map to inspect Street Segments and plan Sun Walks.';
  }
}
