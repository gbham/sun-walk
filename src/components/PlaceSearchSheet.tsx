import { useEffect } from 'react';
import type { PlaceCategory } from '../city-pack/format';
import type {
  PlaceSearchResult,
  SunlitPlaceSuggestion,
} from '../planner/walk-planner';
import type { PickMode } from './SunnyRouteControls';

const CATEGORY_LABELS: Record<PlaceCategory, string> = {
  street: 'Street',
  square: 'Square',
  transit: 'Transit',
  landmark: 'Landmark',
  miradouro: 'Miradouro',
};

function formatDistanceMeters(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(1)} km`;
}

export interface SelectedPlace {
  name: string;
  lat: number;
  lon: number;
}

interface PlaceSearchSheetProps {
  target: PickMode;
  query: string;
  results: readonly PlaceSearchResult[];
  suggestions: readonly SunlitPlaceSuggestion[];
  onQueryChange: (query: string) => void;
  onSelectPlace: (place: SelectedPlace) => void;
  onClose: () => void;
}

export function PlaceSearchSheet({
  target,
  query,
  results,
  suggestions,
  onQueryChange,
  onSelectPlace,
  onClose,
}: PlaceSearchSheetProps) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const trimmedQuery = query.trim();
  const title = target === 'origin' ? 'Set origin' : 'Set destination';

  return (
    <div className="place-search-backdrop" onClick={onClose}>
      <section
        className="place-search-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="place-search-sheet"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="place-search-header">
          <h2 className="place-search-title">{title}</h2>
          <button
            type="button"
            className="place-search-close"
            aria-label="Close place search"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <input
          type="search"
          className="place-search-input"
          data-testid="place-search-input"
          aria-label="Search Lisbon places"
          placeholder="Search streets, squares, transit, landmarks..."
          value={query}
          autoFocus
          onChange={(event) => onQueryChange(event.target.value)}
        />

        {trimmedQuery.length > 0 ? (
          <div className="place-search-body">
            {results.length === 0 ? (
              <p className="place-search-empty">
                No matching places in this City Pack.
              </p>
            ) : (
              <ul className="place-search-list">
                {results.map((place) => (
                  <li key={`${place.category}:${place.name}`}>
                    <button
                      type="button"
                      className="place-search-item"
                      data-testid="place-search-result"
                      onClick={() =>
                        onSelectPlace({
                          name: place.name,
                          lat: place.lat,
                          lon: place.lon,
                        })
                      }
                    >
                      <span className="place-search-item-main">
                        <span className="place-search-item-name">
                          {place.name}
                        </span>
                        <span className="place-search-badge">
                          {CATEGORY_LABELS[place.category]}
                        </span>
                      </span>
                      {place.distanceMeters !== undefined && (
                        <span className="place-search-distance">
                          {formatDistanceMeters(place.distanceMeters)}
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : target === 'destination' ? (
          <div
            className="place-search-body"
            data-testid="sunlit-suggestions-section"
          >
            <div className="place-search-section-label">
              Nearby Sunlit spots
            </div>
            {suggestions.length === 0 ? (
              <p className="place-search-empty">
                No nearby miradouros or squares are Sunlit right now.
              </p>
            ) : (
              <ul className="place-search-list">
                {suggestions.map((suggestion) => (
                  <li key={`${suggestion.category}:${suggestion.name}`}>
                    <button
                      type="button"
                      className="place-search-item"
                      data-testid="sunlit-suggestion-item"
                      onClick={() =>
                        onSelectPlace({
                          name: suggestion.name,
                          lat: suggestion.lat,
                          lon: suggestion.lon,
                        })
                      }
                    >
                      <span className="place-search-item-main">
                        <span className="place-search-item-name">
                          {suggestion.name}
                        </span>
                        <span className="place-search-badges">
                          <span className="place-search-badge">
                            {CATEGORY_LABELS[suggestion.category]}
                          </span>
                          <span className="place-search-sunlit-badge">
                            Sunlit
                          </span>
                        </span>
                      </span>
                      <span className="place-search-distance">
                        {formatDistanceMeters(suggestion.distanceMeters)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <div className="place-search-body">
            <p className="place-search-empty">
              Search a Lisbon street, square, transit stop, or landmark to set
              your origin.
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
