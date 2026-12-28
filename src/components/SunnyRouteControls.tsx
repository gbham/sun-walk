import {
  SUN_LOOP_PRESET_MINUTES,
  type SunLoopDurationMinutes,
  type WalkCandidate,
} from '../planner/walk-planner';
import { formatClockTime } from '../planner/clock-format';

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
  originPlaceName: string | null;
  destinationPlaceName: string | null;
  avoidStairsAndSteepClimbs: boolean;
  onSelectPickMode: (mode: PickMode) => void;
  onToggleAvoidStairs: () => void;
  onOpenSearch: (target: PickMode) => void;
}

export function RouteModeToolbar({
  pickMode,
  hasCustomOrigin,
  hasGpsOrigin,
  hasDestination,
  originPlaceName,
  destinationPlaceName,
  avoidStairsAndSteepClimbs,
  onSelectPickMode,
  onToggleAvoidStairs,
  onOpenSearch,
}: RouteModeToolbarProps) {
  const originLabel = originPlaceName
    ? `Origin: ${originPlaceName}`
    : hasCustomOrigin
      ? 'Origin: Map pin'
      : hasGpsOrigin
        ? 'Origin: Live GPS'
        : 'Origin: Tap map';

  const destinationLabel = destinationPlaceName
    ? `Dest: ${destinationPlaceName}`
    : hasDestination
      ? 'Dest: Map pin'
      : 'Dest: Tap map';

  return (
    <div className="route-controls-wrapper">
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
        <button
          type="button"
          role="switch"
          aria-checked={avoidStairsAndSteepClimbs}
          className={`route-mode-btn ${avoidStairsAndSteepClimbs ? 'route-mode-btn--active' : ''}`}
          data-testid="avoid-stairs-toggle"
          onClick={onToggleAvoidStairs}
        >
          Avoid stairs &amp; steep climbs
        </button>
      </div>
      {avoidStairsAndSteepClimbs && (
        <p className="route-terrain-note" data-testid="avoid-stairs-note">
          Skips mapped stairs and avoids slopes over 10% where possible;
          unmapped steps or curbs may remain.
        </p>
      )}
      <div className="place-search-triggers">
        <button
          type="button"
          className="place-search-trigger"
          data-testid="open-destination-search"
          onClick={() => onOpenSearch('destination')}
        >
          Search destination…
        </button>
        <button
          type="button"
          className="place-search-origin-btn"
          data-testid="open-origin-search"
          onClick={() => onOpenSearch('origin')}
        >
          Search origin
        </button>
      </div>
    </div>
  );
}

interface SunLoopPresetBarProps {
  activeMinutes: SunLoopDurationMinutes | null;
  showUntilSunsetChip?: boolean;
  capAtSunset?: boolean;
  onSelectPreset: (minutes: SunLoopDurationMinutes) => void;
  onToggleUntilSunset?: () => void;
}

export function SunLoopPresetBar({
  activeMinutes,
  showUntilSunsetChip = false,
  capAtSunset = false,
  onSelectPreset,
  onToggleUntilSunset,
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
      {showUntilSunsetChip && onToggleUntilSunset && (
        <button
          type="button"
          className={`sun-loop-preset-btn sun-loop-until-sunset-btn ${capAtSunset ? 'sun-loop-preset-btn--active' : ''}`}
          data-testid="until-sunset-chip"
          aria-pressed={capAtSunset}
          onClick={onToggleUntilSunset}
        >
          Until sunset
        </button>
      )}
    </div>
  );
}

interface RouteCandidatesTrayProps {
  candidates: readonly WalkCandidate[];
  hasPlannedRoute: boolean;
  avoidStairsAndSteepClimbs: boolean;
  selectedIndex: number;
  ariaLabel?: string;
  emptyKind?: 'Sunny Route' | 'Sun Loop';
  onSelectCandidate: (index: number) => void;
  onStartWalk?: () => void;
}

export function RouteCandidatesTray({
  candidates,
  hasPlannedRoute,
  avoidStairsAndSteepClimbs,
  selectedIndex,
  ariaLabel = 'Sunny Route candidates',
  emptyKind = 'Sunny Route',
  onSelectCandidate,
  onStartWalk,
}: RouteCandidatesTrayProps) {
  if (candidates.length === 0) {
    if (!hasPlannedRoute) return null;
    return (
      <section className="route-candidates-tray" aria-label={ariaLabel}>
        <div className="route-empty-notice" role="status">
          {avoidStairsAndSteepClimbs
            ? `No ${emptyKind} found without mapped stairs.`
            : emptyKind === 'Sun Loop'
              ? 'No Sun Loop found for this duration.'
              : 'No Sunny Route found between these points.'}
        </div>
      </section>
    );
  }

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
              {candidate.crossesSunset && (
                <div
                  className="route-card-sunset-warning"
                  data-testid="sunset-crossing-warning"
                >
                  Sun sets mid-walk
                  {candidate.sunsetTimestampMs !== null
                    ? ` (${formatClockTime(candidate.sunsetTimestampMs)})`
                    : ''}
                  {' · post-sunset scored as Shade'}
                </div>
              )}
            </button>
          );
        })}
      </div>
      {onStartWalk && (
        <button
          type="button"
          className="start-walk-btn"
          data-testid="start-walk-button"
          onClick={onStartWalk}
        >
          Start Sun Walk
        </button>
      )}
    </section>
  );
}
