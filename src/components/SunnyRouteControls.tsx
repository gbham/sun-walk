import {
  SUN_LOOP_PRESET_MINUTES,
  type SunLoopDurationMinutes,
  type WalkCandidate,
} from '../planner/walk-planner';

export type PickMode = 'origin' | 'destination';

export function formatWalkDuration(seconds: number): string {
  if (seconds <= 0) return '0 min';
  const mins = Math.max(1, Math.round(seconds / 60));
  return `${mins} min`;
}

export function formatShadeStretch(seconds: number): string {
  const rounded = Math.round(seconds);
  if (rounded <= 0) return '0s';
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}

interface RouteModeToolbarProps {
  pickMode: PickMode;
  hasCustomOrigin: boolean;
  hasGpsOrigin: boolean;
  hasDestination: boolean;
  onSelectPickMode: (mode: PickMode) => void;
}

export function RouteModeToolbar({
  pickMode,
  hasCustomOrigin,
  hasGpsOrigin,
  hasDestination,
  onSelectPickMode,
}: RouteModeToolbarProps) {
  const originLabel = hasCustomOrigin
    ? 'Origin: Map pin'
    : hasGpsOrigin
      ? 'Origin: Live GPS'
      : 'Origin: Tap map';

  const destinationLabel = hasDestination ? 'Dest: Map pin' : 'Dest: Tap map';

  return (
    <div className="route-controls" role="toolbar" aria-label="Route controls">
      <button
        type="button"
        className={`route-mode-btn ${pickMode === 'origin' ? 'route-mode-btn--active' : ''}`}
        data-testid="origin-mode-button"
        aria-pressed={pickMode === 'origin'}
        onClick={() => onSelectPickMode('origin')}
      >
        {originLabel}
      </button>
      <button
        type="button"
        className={`route-mode-btn ${pickMode === 'destination' ? 'route-mode-btn--active' : ''}`}
        data-testid="destination-mode-button"
        aria-pressed={pickMode === 'destination'}
        onClick={() => onSelectPickMode('destination')}
      >
        {destinationLabel}
      </button>
    </div>
  );
}

interface SunLoopPresetBarProps {
  activeMinutes: SunLoopDurationMinutes | null;
  onSelectPreset: (minutes: SunLoopDurationMinutes) => void;
}

export function SunLoopPresetBar({
  activeMinutes,
  onSelectPreset,
}: SunLoopPresetBarProps) {
  return (
    <div
      className="sun-loop-presets"
      role="group"
      aria-label="Sun Loop duration presets"
    >
      <span className="sun-loop-presets-label">Sun Loop:</span>
      {SUN_LOOP_PRESET_MINUTES.map((minutes) => {
        const isActive = activeMinutes === minutes;
        return (
          <button
            key={minutes}
            type="button"
            className={`sun-loop-preset-btn ${isActive ? 'sun-loop-preset-btn--active' : ''}`}
            data-testid={`sun-loop-preset-${minutes}`}
            aria-pressed={isActive}
            onClick={() => onSelectPreset(minutes)}
          >
            {minutes}m
          </button>
        );
      })}
    </div>
  );
}

interface RouteCandidatesTrayProps {
  candidates: readonly WalkCandidate[];
  selectedIndex: number;
  ariaLabel?: string;
  onSelectCandidate: (index: number) => void;
}

export function RouteCandidatesTray({
  candidates,
  selectedIndex,
  ariaLabel = 'Sunny Route candidates',
  onSelectCandidate,
}: RouteCandidatesTrayProps) {
  if (candidates.length === 0) return null;

  return (
    <section className="route-candidates-tray" aria-label={ariaLabel}>
      <div className="route-candidates-list">
        {candidates.map((candidate, index) => {
          const isSelected = index === selectedIndex;
          return (
            <button
              key={candidate.id}
              type="button"
              className={`route-card ${isSelected ? 'route-card--selected' : ''}`}
              data-testid="route-candidate-card"
              aria-pressed={isSelected}
              onClick={() => onSelectCandidate(index)}
            >
              <div className="route-card-header">
                <span className="route-card-label">{candidate.label}</span>
                <span className="route-card-duration">
                  {formatWalkDuration(candidate.durationSeconds)}
                </span>
              </div>
              <div className="route-card-metrics">
                <span className="route-card-sunlit">
                  {candidate.sunlitPercent}% Sunlit
                </span>
                <span className="route-card-shade">
                  Shade Stretch:{' '}
                  {formatShadeStretch(candidate.longestShadeStretchSeconds)}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}
