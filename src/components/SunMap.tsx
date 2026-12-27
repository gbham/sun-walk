import { useCallback, useEffect, useRef, useState } from 'react';
import maplibregl, { type GeoJSONSource } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { GeoPoint } from '../city-pack/format';
import {
  ACTIVE_ROUTE_SOURCE_ID,
  buildActiveRouteGeoJson,
  buildRouteEndpointsGeoJson,
  buildStreetSegmentsGeoJson,
  buildSunnySideCuesGeoJson,
  createMutedBasemapStyle,
  ROUTE_ENDPOINTS_SOURCE_ID,
  STREET_SEGMENTS_SOURCE_ID,
  SUNNY_SIDE_CUES_SOURCE_ID,
} from '../map/sun-map-style';
import type {
  CityPackInfo,
  SunMapSnapshot,
  SunnyRouteCandidate,
  SunnyRoutePlan,
} from '../planner/walk-planner';
import {
  createPlannerWorkerClient,
  type PlannerWorkerClient,
} from '../planner/worker-client';

const FIXTURE_PACK_URL = '/fixtures/lisbon-baixa.swpk';
const FIXTURE_BUILDINGS_URL = '/fixtures/lisbon-baixa-buildings.geojson';
const LISBON_CENTER: [number, number] = [-9.1369, 38.7117];
const MINUTE_MS = 60_000;

interface MapStatus {
  ready: boolean;
  error: string | null;
  sunlitCount: number;
  shadeCount: number;
}

type PickMode = 'origin' | 'destination';

function formatWalkDuration(seconds: number): string {
  if (seconds <= 0) return '0 min';
  const mins = Math.max(1, Math.round(seconds / 60));
  return `${mins} min`;
}

function formatShadeStretch(seconds: number): string {
  const rounded = Math.round(seconds);
  if (rounded <= 0) return '0s';
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}

export function SunMap() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const workerRef = useRef<PlannerWorkerClient | null>(null);
  const packReadyRef = useRef(false);

  const [status, setStatus] = useState<MapStatus>({
    ready: false,
    error: null,
    sunlitCount: 0,
    shadeCount: 0,
  });

  const [gpsOrigin, setGpsOrigin] = useState<GeoPoint | null>(null);
  const [customOrigin, setCustomOrigin] = useState<GeoPoint | null>(null);
  const [destination, setDestination] = useState<GeoPoint | null>(null);
  const [pickMode, setPickMode] = useState<PickMode>('destination');
  const [routePlan, setRoutePlan] = useState<SunnyRoutePlan | null>(null);
  const [selectedCandidateIndex, setSelectedCandidateIndex] = useState(0);

  const effectiveOrigin = customOrigin ?? gpsOrigin;
  const activeCandidate: SunnyRouteCandidate | null =
    routePlan?.candidates[selectedCandidateIndex] ?? null;

  const stateRef = useRef({
    pickMode,
    effectiveOrigin,
    destination,
  });
  stateRef.current = { pickMode, effectiveOrigin, destination };

  const requestRoutePlan = useCallback(
    async (origin: GeoPoint, dest: GeoPoint) => {
      const worker = workerRef.current;
      if (!worker || !packReadyRef.current) return;
      try {
        const plan = await worker.planSunnyRoutes({
          origin,
          destination: dest,
          departureTimestampMs: Date.now(),
        });
        setRoutePlan(plan);
        setSelectedCandidateIndex(0);
      } catch (err) {
        setStatus((prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    },
    [],
  );

  // Request live GPS once on mount for default origin (kept strictly local)
  useEffect(() => {
    if (!('geolocation' in navigator)) return;
    let cancelled = false;

    navigator.geolocation.getCurrentPosition(
      (position) => {
        if (cancelled) return;
        setGpsOrigin({
          lat: position.coords.latitude,
          lon: position.coords.longitude,
        });
      },
      () => {
        // Geolocation unavailable or denied; walker can still tap the map to set origin
      },
      { enableHighAccuracy: false, timeout: 5_000 },
    );

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    const workerClient = createPlannerWorkerClient();
    workerRef.current = workerClient;
    let refreshTimer: number | null = null;

    const map = new maplibregl.Map({
      container,
      style: createMutedBasemapStyle(FIXTURE_BUILDINGS_URL),
      center: LISBON_CENTER,
      zoom: 16.2,
      pitch: 0,
      maxPitch: 0,
      pitchWithRotate: false,
      attributionControl: false,
      canvasContextAttributes: {
        preserveDrawingBuffer: true,
      },
    });
    mapRef.current = map;

    const mapLoaded = new Promise<void>((resolve) => {
      if (map.isStyleLoaded()) {
        resolve();
      } else {
        map.once('load', () => resolve());
      }
    });

    map.on('click', (event) => {
      const tappedPoint: GeoPoint = {
        lat: event.lngLat.lat,
        lon: event.lngLat.lng,
      };
      const {
        pickMode: currentMode,
        effectiveOrigin: currentOrigin,
        destination: currentDest,
      } = stateRef.current;

      if (currentMode === 'origin' || !currentOrigin) {
        setCustomOrigin(tappedPoint);
        setPickMode('destination');
        if (currentDest) {
          void requestRoutePlan(tappedPoint, currentDest);
        }
      } else {
        setDestination(tappedPoint);
        void requestRoutePlan(currentOrigin, tappedPoint);
      }
    });

    function paintSnapshot(packInfo: CityPackInfo, snapshot: SunMapSnapshot) {
      const source = map.getSource(STREET_SEGMENTS_SOURCE_ID) as
        | GeoJSONSource
        | undefined;
      if (!source) return;

      source.setData(
        buildStreetSegmentsGeoJson(packInfo.segments, snapshot.segments),
      );

      let sunlitCount = 0;
      for (const seg of snapshot.segments) {
        if (seg.sunlit) sunlitCount++;
      }

      map.once('idle', () => {
        if (cancelled) return;
        setStatus({
          ready: true,
          error: null,
          sunlitCount,
          shadeCount: snapshot.segments.length - sunlitCount,
        });
      });
    }

    async function bootstrap() {
      try {
        const response = await fetch(FIXTURE_PACK_URL);
        if (!response.ok) {
          throw new Error(
            `Failed to load City Pack (${response.status} ${response.statusText})`,
          );
        }
        const packBuffer = await response.arrayBuffer();
        const [packInfo] = await Promise.all([
          workerClient.loadCityPack(packBuffer),
          mapLoaded,
        ]);
        if (cancelled) return;
        packReadyRef.current = true;

        map.jumpTo({
          center: [packInfo.center.lon, packInfo.center.lat],
          zoom: 16.2,
        });

        const evaluateCurrentMinute = async () => {
          const snapshot = await workerClient.evaluateSunMap(Date.now());
          if (cancelled) return;
          paintSnapshot(packInfo, snapshot);
        };

        await evaluateCurrentMinute();
        refreshTimer = window.setInterval(() => {
          void evaluateCurrentMinute();
        }, MINUTE_MS);
      } catch (err) {
        if (cancelled) return;
        setStatus((prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }

    void bootstrap();

    return () => {
      cancelled = true;
      packReadyRef.current = false;
      if (refreshTimer !== null) {
        window.clearInterval(refreshTimer);
      }
      workerClient.terminate();
      workerRef.current = null;
      map.remove();
      mapRef.current = null;
    };
  }, [requestRoutePlan]);

  // Keep active route line, Sunny Side cues, and endpoint pins synchronized on the map
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !map.isStyleLoaded()) return;

    const routeSource = map.getSource(ACTIVE_ROUTE_SOURCE_ID) as
      | GeoJSONSource
      | undefined;
    const cuesSource = map.getSource(SUNNY_SIDE_CUES_SOURCE_ID) as
      | GeoJSONSource
      | undefined;
    const endpointsSource = map.getSource(ROUTE_ENDPOINTS_SOURCE_ID) as
      | GeoJSONSource
      | undefined;

    routeSource?.setData(buildActiveRouteGeoJson(activeCandidate));
    cuesSource?.setData(buildSunnySideCuesGeoJson(activeCandidate));
    endpointsSource?.setData(
      buildRouteEndpointsGeoJson(effectiveOrigin, destination),
    );
  }, [activeCandidate, effectiveOrigin, destination, status.ready]);

  const handleClearRoute = () => {
    setCustomOrigin(null);
    setDestination(null);
    setRoutePlan(null);
    setSelectedCandidateIndex(0);
    setPickMode('destination');
  };

  const originLabel = customOrigin
    ? 'Origin: Map pin'
    : gpsOrigin
      ? 'Origin: Live GPS'
      : 'Origin: Tap map';

  const destinationLabel = destination ? 'Dest: Map pin' : 'Dest: Tap map';

  const activeRouteSegmentsAttr = activeCandidate
    ? activeCandidate.steps.map((s) => s.segmentId).join(',')
    : '';
  const activeSunnySideCuesAttr = activeCandidate
    ? activeCandidate.steps
        .filter(
          (s) =>
            s.hasDualSidewalks &&
            (s.sunnySide === 'left' || s.sunnySide === 'right'),
        )
        .map((s) => `${s.segmentId}:${s.sunnySide}`)
        .join(',')
    : '';

  return (
    <div className="sun-walk-shell">
      <div
        ref={containerRef}
        className="sun-map-canvas"
        aria-label="Live Sunlit and Shade street map"
      />

      <header className="sun-map-hud">
        <div className="sun-map-hud-row">
          <div className="sun-map-title">Sun Walk</div>
          <div className="sun-map-legend" aria-live="polite">
            <span className="legend-item">
              <span className="legend-swatch legend-swatch--sunlit" />
              Sunlit {status.ready ? `(${status.sunlitCount})` : ''}
            </span>
            <span className="legend-item">
              <span className="legend-swatch legend-swatch--shade" />
              Shade {status.ready ? `(${status.shadeCount})` : ''}
            </span>
          </div>
        </div>

        <div className="route-controls" role="toolbar" aria-label="Route controls">
          <button
            type="button"
            className={`route-mode-btn ${pickMode === 'origin' ? 'route-mode-btn--active' : ''}`}
            data-testid="origin-mode-button"
            aria-pressed={pickMode === 'origin'}
            onClick={() => setPickMode('origin')}
          >
            {originLabel}
          </button>
          <button
            type="button"
            className={`route-mode-btn ${pickMode === 'destination' ? 'route-mode-btn--active' : ''}`}
            data-testid="destination-mode-button"
            aria-pressed={pickMode === 'destination'}
            onClick={() => setPickMode('destination')}
          >
            {destinationLabel}
          </button>
          {(destination || customOrigin) && (
            <button
              type="button"
              className="route-clear-btn"
              data-testid="clear-route-button"
              onClick={handleClearRoute}
            >
              Clear
            </button>
          )}
        </div>

        {status.ready && (
          <span className="sr-only" data-testid="sun-map-ready">
            Map ready
          </span>
        )}
        {status.error && (
          <div className="sun-map-error" role="alert">
            {status.error}
          </div>
        )}
      </header>

      {routePlan && routePlan.candidates.length > 0 && (
        <section
          className="route-candidates-tray"
          aria-label="Sunny Route candidates"
        >
          <span
            className="sr-only"
            data-testid="active-route-map-state"
            data-route-segments={activeRouteSegmentsAttr}
            data-sunny-side-cues={activeSunnySideCuesAttr}
          />
          <div className="route-candidates-list">
            {routePlan.candidates.map((candidate, index) => {
              const isSelected = index === selectedCandidateIndex;
              return (
                <button
                  key={candidate.id}
                  type="button"
                  className={`route-card ${isSelected ? 'route-card--selected' : ''}`}
                  data-testid="route-candidate-card"
                  aria-pressed={isSelected}
                  onClick={() => setSelectedCandidateIndex(index)}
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
                  {candidate.sunnySideCueCount > 0 && (
                    <div className="route-card-cues">
                      {candidate.sunnySideCueCount} Sunny Side{' '}
                      {candidate.sunnySideCueCount === 1 ? 'cue' : 'cues'}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </section>
      )}

      <footer className="sun-map-footer">
        <span>Direção-Geral do Território (CC BY 4.0)</span>
        <span aria-hidden="true"> · </span>
        <span>© OpenStreetMap contributors</span>
      </footer>
    </div>
  );
}
