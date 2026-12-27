import { useCallback, useEffect, useRef, useState } from 'react';
import maplibregl, { type GeoJSONSource } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { GeoPoint } from '../city-pack/format';
import { findNearestStreetSegment } from '../debug/field-debug';
import {
  isWithinLisbonBounds,
  LISBON_CENTER,
  type LocationFallbackReason,
} from '../location/lisbon-location';
import {
  ACTIVE_ROUTE_SOURCE_ID,
  ACTIVE_STREET_SEGMENT_LAYER_ID,
  buildActiveRouteGeoJson,
  buildRouteEndpointsGeoJson,
  buildStreetSegmentsGeoJson,
  buildSunnySideCuesGeoJson,
  createMutedBasemapStyle,
  ROUTE_ENDPOINTS_SOURCE_ID,
  STREET_SEGMENTS_LAYER_ID,
  STREET_SEGMENTS_SOURCE_ID,
  SUNNY_SIDE_CUES_SOURCE_ID,
} from '../map/sun-map-style';
import type {
  CityPackInfo,
  PlaceSearchResult,
  StreetSegmentSunState,
  SunMapSnapshot,
  SunlitPlaceSuggestion,
  SunnyRouteCandidate,
  SunnyRoutePlan,
} from '../planner/walk-planner';
import {
  createPlannerWorkerClient,
  type PlannerWorkerClient,
} from '../planner/worker-client';
import { FieldDebugPanel } from './FieldDebugPanel';
import { LocationFallbackNotice } from './LocationFallbackNotice';
import { PlaceSearchSheet, type SelectedPlace } from './PlaceSearchSheet';
import {
  RouteCandidatesTray,
  RouteModeToolbar,
  type PickMode,
} from './SunnyRouteControls';

const FIXTURE_PACK_URL = '/fixtures/lisbon-baixa.swpk';
const FIXTURE_BUILDINGS_URL = '/fixtures/lisbon-baixa-buildings.geojson';
const INITIAL_MAP_CENTER: [number, number] = [
  LISBON_CENTER.lon,
  LISBON_CENTER.lat,
];
const DEFAULT_MAP_ZOOM = 16.2;
const MINUTE_MS = 60_000;
const GEOLOCATION_TIMEOUT_MS = 5_000;
const TAP_HIT_RADIUS_PX = 16;

interface MapStatus {
  ready: boolean;
  error: string | null;
  sunlitCount: number;
  shadeCount: number;
  timestampMs: number | null;
}

export function SunMap() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const workerRef = useRef<PlannerWorkerClient | null>(null);
  const packReadyRef = useRef(false);
  const packInfoRef = useRef<CityPackInfo | null>(null);
  const snapshotRef = useRef<SunMapSnapshot | null>(null);
  const userSelectedSegmentRef = useRef(false);
  const userMovedMapRef = useRef(false);

  const [status, setStatus] = useState<MapStatus>({
    ready: false,
    error: null,
    sunlitCount: 0,
    shadeCount: 0,
    timestampMs: null,
  });
  const [fallbackReason, setFallbackReason] =
    useState<LocationFallbackReason | null>(null);
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const [activeSegmentId, setActiveSegmentId] = useState<number | null>(null);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !map.getLayer(ACTIVE_STREET_SEGMENT_LAYER_ID)) {
      return;
    }
    map.setFilter(ACTIVE_STREET_SEGMENT_LAYER_ID, [
      '==',
      ['get', 'segmentId'],
      activeSegmentId ?? -1,
    ]);
  }, [activeSegmentId, status.ready]);

  const [gpsOrigin, setGpsOrigin] = useState<GeoPoint | null>(null);
  const [customOrigin, setCustomOrigin] = useState<GeoPoint | null>(null);
  const [originPlaceName, setOriginPlaceName] = useState<string | null>(null);
  const [destination, setDestination] = useState<GeoPoint | null>(null);
  const [destinationPlaceName, setDestinationPlaceName] = useState<
    string | null
  >(null);
  const [pickMode, setPickMode] = useState<PickMode>('destination');
  const [routePlan, setRoutePlan] = useState<SunnyRoutePlan | null>(null);
  const [selectedCandidateIndex, setSelectedCandidateIndex] = useState(0);
  const [searchTarget, setSearchTarget] = useState<PickMode | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<PlaceSearchResult[]>([]);
  const [sunlitSuggestions, setSunlitSuggestions] = useState<
    SunlitPlaceSuggestion[]
  >([]);

  const effectiveOrigin = customOrigin ?? gpsOrigin;
  const activeCandidate: SunnyRouteCandidate | null =
    routePlan?.candidates[selectedCandidateIndex] ?? null;

  const routeSelectionRef = useRef({
    pickMode,
    effectiveOrigin,
    destination,
  });
  routeSelectionRef.current = { pickMode, effectiveOrigin, destination };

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
      center: INITIAL_MAP_CENTER,
      zoom: DEFAULT_MAP_ZOOM,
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

    map.on('dragstart', () => {
      userMovedMapRef.current = true;
    });
    map.on('zoomstart', (event) => {
      if (event.originalEvent) {
        userMovedMapRef.current = true;
      }
    });

    map.on('click', (event) => {
      const tappedPoint: GeoPoint = {
        lat: event.lngLat.lat,
        lon: event.lngLat.lng,
      };
      const packInfo = packInfoRef.current;
      if (packInfo) {
        const hitBox: [[number, number], [number, number]] = [
          [event.point.x - TAP_HIT_RADIUS_PX, event.point.y - TAP_HIT_RADIUS_PX],
          [event.point.x + TAP_HIT_RADIUS_PX, event.point.y + TAP_HIT_RADIUS_PX],
        ];
        const features = map.queryRenderedFeatures(hitBox, {
          layers: [STREET_SEGMENTS_LAYER_ID],
        });

        const hitSegmentId = features[0]?.properties?.segmentId;
        const nextSegmentId =
          typeof hitSegmentId === 'number'
            ? hitSegmentId
            : findNearestStreetSegment(tappedPoint, packInfo.segments);

        if (nextSegmentId !== null) {
          userSelectedSegmentRef.current = true;
          setActiveSegmentId(nextSegmentId);
        }
      }

      const {
        pickMode: currentMode,
        effectiveOrigin: currentOrigin,
        destination: currentDest,
      } = routeSelectionRef.current;

      if (currentMode === 'origin' || !currentOrigin) {
        setCustomOrigin(tappedPoint);
        setOriginPlaceName(null);
        setPickMode('destination');
        if (currentDest) {
          void requestRoutePlan(tappedPoint, currentDest);
        }
      } else {
        setDestination(tappedPoint);
        setDestinationPlaceName(null);
        void requestRoutePlan(currentOrigin, tappedPoint);
      }
    });

    function paintSnapshot(packInfo: CityPackInfo, snapshot: SunMapSnapshot) {
      const source = map.getSource(STREET_SEGMENTS_SOURCE_ID) as
        | GeoJSONSource
        | undefined;
      if (!source) return;

      snapshotRef.current = snapshot;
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
          timestampMs: snapshot.timestampMs,
        });
      });
    }

    function applyFallback(reason: LocationFallbackReason) {
      setFallbackReason(reason);
      setNoticeDismissed(false);
    }

    function requestUserLocation(packInfo: CityPackInfo) {
      if (!('geolocation' in navigator)) {
        applyFallback('unavailable');
        return;
      }

      navigator.geolocation.getCurrentPosition(
        (position) => {
          if (cancelled) return;
          // Keep user GPS strictly in memory; never persist or transmit it.
          const coords: GeoPoint = {
            lat: position.coords.latitude,
            lon: position.coords.longitude,
          };

          if (isWithinLisbonBounds(coords)) {
            setGpsOrigin(coords);
            setFallbackReason(null);
            if (!userMovedMapRef.current) {
              map.jumpTo({
                center: [coords.lon, coords.lat],
                zoom: DEFAULT_MAP_ZOOM,
              });
            }
            if (!userSelectedSegmentRef.current) {
              setActiveSegmentId(
                findNearestStreetSegment(coords, packInfo.segments),
              );
            }
          } else {
            applyFallback('out-of-lisbon');
          }
        },
        (error) => {
          if (cancelled) return;
          applyFallback(
            error.code === error.PERMISSION_DENIED
              ? 'permission-denied'
              : 'unavailable',
          );
        },
        {
          enableHighAccuracy: false,
          timeout: GEOLOCATION_TIMEOUT_MS,
          maximumAge: MINUTE_MS,
        },
      );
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

        packInfoRef.current = packInfo;
        map.jumpTo({
          center: [packInfo.center.lon, packInfo.center.lat],
          zoom: DEFAULT_MAP_ZOOM,
        });
        setActiveSegmentId(
          findNearestStreetSegment(packInfo.center, packInfo.segments),
        );

        requestUserLocation(packInfo);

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
      mapRef.current = null;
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
    if (!map) return;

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

  useEffect(() => {
    if (!searchTarget || !packReadyRef.current) return;
    const worker = workerRef.current;
    const packInfo = packInfoRef.current;
    if (!worker || !packInfo) return;

    let cancelled = false;
    const near = effectiveOrigin ?? packInfo.center;
    const trimmed = searchQuery.trim();

    if (trimmed.length > 0) {
      void worker
        .searchPlaces({ query: trimmed, near })
        .then((results) => {
          if (!cancelled) setSearchResults(results);
        })
        .catch(() => {
          if (!cancelled) setSearchResults([]);
        });
    } else {
      setSearchResults([]);
      if (searchTarget === 'destination') {
        void worker
          .suggestSunlitPlaces({ near, timestampMs: Date.now() })
          .then((suggestions) => {
            if (!cancelled) setSunlitSuggestions(suggestions);
          })
          .catch(() => {
            if (!cancelled) setSunlitSuggestions([]);
          });
      }
    }

    return () => {
      cancelled = true;
    };
  }, [searchTarget, searchQuery, effectiveOrigin, status.ready]);

  const handleOpenSearch = useCallback((target: PickMode) => {
    setSearchQuery('');
    setSearchResults([]);
    setSearchTarget(target);
  }, []);

  const handleCloseSearch = useCallback(() => {
    setSearchTarget(null);
    setSearchQuery('');
  }, []);

  const handleSelectPlace = useCallback(
    (place: SelectedPlace) => {
      const point: GeoPoint = { lat: place.lat, lon: place.lon };
      if (searchTarget === 'origin') {
        setCustomOrigin(point);
        setOriginPlaceName(place.name);
        setPickMode('destination');
        if (destination) {
          void requestRoutePlan(point, destination);
        }
      } else if (searchTarget === 'destination') {
        setDestination(point);
        setDestinationPlaceName(place.name);
        if (effectiveOrigin) {
          void requestRoutePlan(effectiveOrigin, point);
        } else {
          setPickMode('origin');
        }
      }
      setSearchTarget(null);
      setSearchQuery('');
    },
    [searchTarget, destination, effectiveOrigin, requestRoutePlan],
  );

  const activeSegmentState: StreetSegmentSunState | undefined =
    activeSegmentId !== null
      ? snapshotRef.current?.segments[activeSegmentId]
      : undefined;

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

        <RouteModeToolbar
          pickMode={pickMode}
          hasCustomOrigin={customOrigin !== null}
          hasGpsOrigin={gpsOrigin !== null}
          hasDestination={destination !== null}
          originPlaceName={originPlaceName}
          destinationPlaceName={destinationPlaceName}
          onSelectPickMode={setPickMode}
          onOpenSearch={handleOpenSearch}
        />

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

      {fallbackReason !== null && !noticeDismissed && (
        <LocationFallbackNotice
          reason={fallbackReason}
          onDismiss={() => setNoticeDismissed(true)}
        />
      )}

      <FieldDebugPanel
        activeSegmentId={activeSegmentId}
        activeSegmentState={activeSegmentState}
        snapshotTimestampMs={status.timestampMs}
      />

      <RouteCandidatesTray
        candidates={routePlan?.candidates ?? []}
        selectedIndex={selectedCandidateIndex}
        onSelectCandidate={setSelectedCandidateIndex}
      />

      {searchTarget !== null && (
        <PlaceSearchSheet
          target={searchTarget}
          query={searchQuery}
          results={searchResults}
          suggestions={sunlitSuggestions}
          onQueryChange={setSearchQuery}
          onSelectPlace={handleSelectPlace}
          onClose={handleCloseSearch}
        />
      )}

      <footer className="sun-map-footer">
        <span>Direção-Geral do Território (CC BY 4.0)</span>
        <span aria-hidden="true"> · </span>
        <span>© OpenStreetMap contributors</span>
      </footer>
    </div>
  );
}
