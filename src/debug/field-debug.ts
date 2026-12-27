import type { StreetSegmentSunState } from '../planner/walk-planner';
export { findNearestStreetSegment } from '../planner/segment-sun';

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
