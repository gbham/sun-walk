import type { SunnyRouteCandidate } from '../planner/walk-planner';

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
  onSelectPickMode: (mode: PickMode) => void;
  onOpenSearch: (target: PickMode) => void;
}

export function RouteModeToolbar({
  pickMode,
  hasCustomOrigin,
  hasGpsOrigin,
  hasDestination,
  originPlaceName,
  destinationPlaceName,
  onSelectPickMode,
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
    <div className="route-controls-group">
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

interface RouteCandidatesTrayProps {
  candidates: readonly SunnyRouteCandidate[];
  selectedIndex: number;
  onSelectCandidate: (index: number) => void;
}

export function RouteCandidatesTray({
  candidates,
  selectedIndex,
  onSelectCandidate,
}: RouteCandidatesTrayProps) {
  if (candidates.length === 0) return null;

  return (
    <section
      className="route-candidates-tray"
      aria-label="Sunny Route candidates"
    >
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
