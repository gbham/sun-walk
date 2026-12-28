import { useEffect, useState } from 'react';
import {
  formatFieldDebugLog,
  formatModelSunState,
  type ObservedSunState,
} from '../debug/field-debug';
import type { StreetSegmentSunState } from '../planner/walk-planner';

interface FieldDebugPanelProps {
  activeSegmentId: number | null;
  activeSegmentState: StreetSegmentSunState | undefined;
  snapshotTimestampMs: number | null;
}

export function FieldDebugPanel({
  activeSegmentId,
  activeSegmentState,
  snapshotTimestampMs,
}: FieldDebugPanelProps) {
  const [open, setOpen] = useState(false);
  const [observedState, setObservedState] =
    useState<ObservedSunState>('sunlit');
  const [observedNote, setObservedNote] = useState('');
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);

  useEffect(() => {
    setCopyFeedback(null);
  }, [activeSegmentId]);

  async function handleCopyDebugLog() {
    if (activeSegmentId === null) {
      setCopyFeedback('Tap a Street Segment first.');
      return;
    }

    const payload = formatFieldDebugLog({
      segmentId: activeSegmentId,
      timestampMs: Date.now(),
      observedState,
      observedNote,
      modelState: activeSegmentState,
    });

    try {
      await navigator.clipboard.writeText(payload);
      setCopyFeedback('Copied to clipboard');
    } catch {
      setCopyFeedback('Could not access clipboard');
    }
  }

  return (
    <div className="field-debug-dock">
      {open && (
        <section
          className="field-debug-panel"
          aria-label="Field debug log"
          data-testid="field-debug-panel"
        >
          <div className="field-debug-header">
            <strong data-testid="active-segment-id">
              {activeSegmentId !== null
                ? `Street Segment #${activeSegmentId}`
                : 'No Street Segment selected'}
            </strong>
            <button
              type="button"
              className="field-debug-close"
              aria-label="Close field debug"
              onClick={() => setOpen(false)}
            >
              ×
            </button>
          </div>
          <div className="field-debug-meta">
            <span>
              {snapshotTimestampMs !== null
                ? new Date(snapshotTimestampMs).toISOString()
                : '—'}
            </span>
            {activeSegmentState && (
              <span>Model: {formatModelSunState(activeSegmentState)}</span>
            )}
          </div>
          <fieldset className="field-debug-observed-group">
            <legend className="sr-only">Observed sun or shade</legend>
            <label className="field-debug-radio">
              <input
                type="radio"
                name="observed-sun-state"
                value="sunlit"
                checked={observedState === 'sunlit'}
                onChange={() => {
                  setObservedState('sunlit');
                  setCopyFeedback(null);
                }}
              />
              Sunlit
            </label>
            <label className="field-debug-radio">
              <input
                type="radio"
                name="observed-sun-state"
                value="shade"
                checked={observedState === 'shade'}
                onChange={() => {
                  setObservedState('shade');
                  setCopyFeedback(null);
                }}
              />
              Shade
            </label>
          </fieldset>
          <label className="field-debug-note-label" htmlFor="field-debug-note">
            Observed note
            <input
              id="field-debug-note"
              type="text"
              className="field-debug-note-input"
              value={observedNote}
              placeholder="e.g. West sidewalk sunlit"
              onChange={(event) => {
                setObservedNote(event.target.value);
                setCopyFeedback(null);
              }}
            />
          </label>
          <div className="field-debug-actions">
            <button
              type="button"
              className="field-debug-copy"
              onClick={() => void handleCopyDebugLog()}
            >
              Copy debug log
            </button>
            {copyFeedback && (
              <span className="field-debug-feedback" role="status">
                {copyFeedback}
              </span>
            )}
          </div>
        </section>
      )}

      <button
        type="button"
        className="field-debug-trigger"
        aria-expanded={open}
        onClick={() => {
          setOpen((prev) => !prev);
          setCopyFeedback(null);
        }}
      >
        Field debug
      </button>
    </div>
  );
}
