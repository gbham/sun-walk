import type { WalkCandidate } from '../planner/walk-planner';
import { formatShadeStretch, formatWalkDuration } from './SunnyRouteControls';

interface ActiveWalkBarProps {
  kind: 'sunny-route' | 'sun-loop';
  candidate: WalkCandidate;
  remainingLoopSeconds: number | null;
  replanning: boolean;
  onReplan: () => void;
  onEndWalk: () => void;
}

function formatRemainingLoopClock(remainingSeconds: number): string {
  if (remainingSeconds <= 0) {
    return 'Loop time expired';
  }
  const mins = Math.max(1, Math.round(remainingSeconds / 60));
  return `${mins} min left`;
}

export function ActiveWalkBar({
  kind,
  candidate,
  remainingLoopSeconds,
  replanning,
  onReplan,
  onEndWalk,
}: ActiveWalkBarProps) {
  const modeTitle =
    kind === 'sun-loop' ? 'Active Sun Loop' : 'Active Sunny Route';

  return (
    <section
      className="active-walk-bar"
      aria-label="Active Sun Walk"
      data-testid="active-walk-bar"
    >
      <div className="active-walk-info">
        <div className="active-walk-header">
          <span className="active-walk-title">{modeTitle}</span>
          {remainingLoopSeconds !== null && (
            <span
              className={`active-walk-clock ${remainingLoopSeconds <= 0 ? 'active-walk-clock--expired' : ''}`}
              data-testid="active-walk-loop-clock"
            >
              {formatRemainingLoopClock(remainingLoopSeconds)}
            </span>
          )}
        </div>
        <div className="active-walk-metrics">
          <span className="active-walk-label">{candidate.label}</span>
          <span aria-hidden="true">·</span>
          <span
            className="active-walk-duration"
            data-testid="active-walk-duration"
          >
            {formatWalkDuration(candidate.durationSeconds)}
          </span>
          <span aria-hidden="true">·</span>
          <span className="active-walk-sunlit">
            {candidate.sunlitPercent}% Sunlit
          </span>
          <span aria-hidden="true">·</span>
          <span className="active-walk-shade">
            Shade Stretch:{' '}
            {formatShadeStretch(candidate.longestShadeStretchSeconds)}
          </span>
        </div>
      </div>

      <div className="active-walk-actions">
        <button
          type="button"
          className="replan-walk-btn"
          data-testid="replan-walk-button"
          disabled={replanning}
          onClick={onReplan}
        >
          {replanning ? 'Re-planning…' : 'Re-plan'}
        </button>
        <button
          type="button"
          className="end-walk-btn"
          data-testid="end-walk-button"
          onClick={onEndWalk}
        >
          End
        </button>
      </div>
    </section>
  );
}
