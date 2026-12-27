import type { GeoPoint, StreetSegmentGeometry } from '../city-pack/format';
import type { StreetSegmentSunState } from '../planner/walk-planner';

export type ObservedSunState = 'sunlit' | 'shade';

export interface FieldDebugEntry {
  segmentId: number;
  timestampMs: number;
  observedState: ObservedSunState;
  observedNote: string;
  modelState?: StreetSegmentSunState;
}

export function formatModelSunState(state: StreetSegmentSunState): string {
  return state.sunlit ? `Sunlit (${state.sunnySide})` : 'Shade';
}

export function formatFieldDebugLog(entry: FieldDebugEntry): string {
  const timestampIso = new Date(entry.timestampMs).toISOString();
  const observedLabel = entry.observedState === 'sunlit' ? 'Sunlit' : 'Shade';
  const trimmedNote = entry.observedNote.trim();
  const observedLine = trimmedNote
    ? `Observed: ${observedLabel} — ${trimmedNote}`
    : `Observed: ${observedLabel}`;

  const lines = [
    `Street Segment: ${entry.segmentId}`,
    `Timestamp: ${timestampIso}`,
  ];

  if (entry.modelState) {
    lines.push(`Model: ${formatModelSunState(entry.modelState)}`);
  }

  lines.push(observedLine);
  return lines.join('\n');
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
