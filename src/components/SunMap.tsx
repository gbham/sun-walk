import { useCallback, useEffect, useRef, useState } from 'react';
import maplibregl, { type GeoJSONSource } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { GeoPoint } from '../city-pack/format';
import {
  DEFAULT_ATTRIBUTION,
  fetchCityPackBuffer,
  resolveCityPackAssets,
  type CityPackAttribution,
} from '../city-pack/manifest';
import { findNearestStreetSegment } from '../debug/field-debug';
import {
  isWithinLisbonBounds,
  LISBON_CENTER,
  type LocationFallbackReason,
} from '../location/lisbon-location';
import { ensurePmtilesProtocolRegistered } from '../map/pmtiles-protocol';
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
  StreetSegmentSunState,
  SunLoopDurationMinutes,
  SunLoopPlan,
  SunMapSnapshot,
  SunnyRoutePlan,
  WalkCandidate,
} from '../planner/walk-planner';
import {
  createPlannerWorkerClient,
  type PlannerWorkerClient,
} from '../planner/worker-client';
import { FieldDebugPanel } from './FieldDebugPanel';
import { LocationFallbackNotice } from './LocationFallbackNotice';
import {
  RouteCandidatesTray,
  RouteModeToolbar,
  SunLoopPresetBar,
  type PickMode,
} from './SunnyRouteControls';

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
  const [attribution, setAttribution] =
    useState<CityPackAttribution>(DEFAULT_ATTRIBUTION);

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
  const [destination, setDestination] = useState<GeoPoint | null>(null);
  const [pickMode, setPickMode] = useState<PickMode>('destination');
  const [avoidStairsAndSteepClimbs, setAvoidStairsAndSteepClimbs] =
    useState(false);
  const [activeLoopMinutes, setActiveLoopMinutes] =
    useState<SunLoopDurationMinutes | null>(null);
  const [walkPlan, setWalkPlan] = useState<
    | { kind: 'sunny-route'; plan: SunnyRoutePlan }
    | { kind: 'sun-loop'; plan: SunLoopPlan }
    | null
  >(null);
  const [selectedCandidateIndex, setSelectedCandidateIndex] = useState(0);

  const effectiveOrigin = customOrigin ?? gpsOrigin;
  const activeCandidates: readonly WalkCandidate[] =
    walkPlan?.plan.candidates ?? [];
  const activeCandidate: WalkCandidate | null =
    activeCandidates[selectedCandidateIndex] ?? null;

  const routeSelectionRef = useRef({
    pickMode,
    effectiveOrigin,
    destination,
    activeLoopMinutes,
    avoidStairsAndSteepClimbs,
  });
  routeSelectionRef.current = {
    pickMode,
    effectiveOrigin,
    destination,
    activeLoopMinutes,
    avoidStairsAndSteepClimbs,
  };

  const runWorkerPlan = useCallback(
    async (
      execute: (
        worker: PlannerWorkerClient,
      ) => Promise<
        | { kind: 'sunny-route'; plan: SunnyRoutePlan }
        | { kind: 'sun-loop'; plan: SunLoopPlan }
      >,
    ) => {
      const worker = workerRef.current;
      if (!worker || !packReadyRef.current) return;
      try {
        const nextPlan = await execute(worker);
        setWalkPlan(nextPlan);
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

  const requestRoutePlan = useCallback(
    (origin: GeoPoint, dest: GeoPoint, avoidStairs: boolean) =>
      runWorkerPlan(async (worker) => ({
        kind: 'sunny-route',
        plan: await worker.planSunnyRoutes({
          origin,
          destination: dest,
          departureTimestampMs: Date.now(),
          avoidStairsAndSteepClimbs: avoidStairs,
        }),
      })),
    [runWorkerPlan],
  );

  const requestSunLoopPlan = useCallback(
    (
      origin: GeoPoint,
      targetDurationMinutes: SunLoopDurationMinutes,
      avoidStairs: boolean,
    ) =>
      runWorkerPlan(async (worker) => ({
        kind: 'sun-loop',
        plan: await worker.planSunLoops({
          origin,
          targetDurationMinutes,
          departureTimestampMs: Date.now(),
          avoidStairsAndSteepClimbs: avoidStairs,
        }),
      })),
    [runWorkerPlan],
  );

  const handleSelectLoopPreset = useCallback(
    (minutes: SunLoopDurationMinutes) => {
      const origin =
        effectiveOrigin ?? packInfoRef.current?.center ?? LISBON_CENTER;
      setActiveLoopMinutes(minutes);
      setDestination(null);
      void requestSunLoopPlan(
        origin,
        minutes,
        routeSelectionRef.current.avoidStairsAndSteepClimbs,
      );
    },
    [effectiveOrigin, requestSunLoopPlan],
  );

  const handleToggleAvoidStairs = useCallback(() => {
    setAvoidStairsAndSteepClimbs((prev) => {
      const next = !prev;
      const {
        effectiveOrigin: currentOrigin,
        destination: currentDest,
        activeLoopMinutes: currentLoopMinutes,
      } = routeSelectionRef.current;
      if (currentLoopMinutes !== null) {
        const origin =
          currentOrigin ?? packInfoRef.current?.center ?? LISBON_CENTER;
        void requestSunLoopPlan(origin, currentLoopMinutes, next);
      } else if (currentOrigin && currentDest) {
        void requestRoutePlan(currentOrigin, currentDest, next);
      }
      return next;
    });
  }, [requestRoutePlan, requestSunLoopPlan]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    const workerClient = createPlannerWorkerClient();
    workerRef.current = workerClient;
    let refreshTimer: number | null = null;
    let map: maplibregl.Map | null = null;

    function attachMapListeners(instance: maplibregl.Map) {
      instance.on('dragstart', () => {
        userMovedMapRef.current = true;
      });
      instance.on('zoomstart', (event) => {
        if (event.originalEvent) {
          userMovedMapRef.current = true;
        }
      });

      instance.on('click', (event) => {
        const tappedPoint: GeoPoint = {
          lat: event.lngLat.lat,
          lon: event.lngLat.lng,
        };
        const packInfo = packInfoRef.current;
        if (packInfo) {
          const hitBox: [[number, number], [number, number]] = [
            [
              event.point.x - TAP_HIT_RADIUS_PX,
              event.point.y - TAP_HIT_RADIUS_PX,
            ],
            [
              event.point.x + TAP_HIT_RADIUS_PX,
              event.point.y + TAP_HIT_RADIUS_PX,
            ],
          ];
          const features = instance.queryRenderedFeatures(hitBox, {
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
          activeLoopMinutes: currentLoopMinutes,
          avoidStairsAndSteepClimbs: currentAvoidStairs,
        } = routeSelectionRef.current;

        if (currentMode === 'origin' || !currentOrigin) {
          setCustomOrigin(tappedPoint);
          setPickMode('destination');
          if (currentLoopMinutes !== null) {
            void requestSunLoopPlan(
              tappedPoint,
              currentLoopMinutes,
              currentAvoidStairs,
            );
          } else if (currentDest) {
            void requestRoutePlan(tappedPoint, currentDest, currentAvoidStairs);
          }
        } else {
          setActiveLoopMinutes(null);
          setDestination(tappedPoint);
          void requestRoutePlan(currentOrigin, tappedPoint, currentAvoidStairs);
        }
      });
    }

    function paintSnapshot(
      instance: maplibregl.Map,
      packInfo: CityPackInfo,
      snapshot: SunMapSnapshot,
    ) {
      const source = instance.getSource(STREET_SEGMENTS_SOURCE_ID) as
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

      instance.once('idle', () => {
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

    function requestUserLocation(
      instance: maplibregl.Map,
      packInfo: CityPackInfo,
    ) {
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
              instance.jumpTo({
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
        const assets = await resolveCityPackAssets();
        if (cancelled) return;
        setAttribution(assets.attribution);

        if (assets.basemap.kind === 'pmtiles') {
          ensurePmtilesProtocolRegistered();
        }

        const instance = new maplibregl.Map({
          container: container!,
          style: createMutedBasemapStyle(assets.basemap),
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
        map = instance;
        mapRef.current = instance;
        attachMapListeners(instance);

        const mapLoaded = new Promise<void>((resolve) => {
          if (instance.isStyleLoaded()) {
            resolve();
          } else {
            instance.once('load', () => resolve());
          }
        });

        const packBuffer = await fetchCityPackBuffer(assets);
        if (cancelled) return;

        const [packInfo] = await Promise.all([
          workerClient.loadCityPack(packBuffer),
          mapLoaded,
        ]);
        if (cancelled) return;
        packReadyRef.current = true;

        packInfoRef.current = packInfo;
        instance.jumpTo({
          center: [packInfo.center.lon, packInfo.center.lat],
          zoom: DEFAULT_MAP_ZOOM,
        });
        setActiveSegmentId(
          findNearestStreetSegment(packInfo.center, packInfo.segments),
        );

        requestUserLocation(instance, packInfo);

        const evaluateCurrentMinute = async () => {
          const snapshot = await workerClient.evaluateSunMap(Date.now());
          if (cancelled) return;
          paintSnapshot(instance, packInfo, snapshot);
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
      map?.remove();
    };
  }, [requestRoutePlan, requestSunLoopPlan]);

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
          avoidStairsAndSteepClimbs={avoidStairsAndSteepClimbs}
          onSelectPickMode={setPickMode}
          onToggleAvoidStairs={handleToggleAvoidStairs}
        />

        <SunLoopPresetBar
          activeMinutes={activeLoopMinutes}
          onSelectPreset={handleSelectLoopPreset}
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
        candidates={activeCandidates}
        hasPlannedRoute={walkPlan !== null}
        avoidStairsAndSteepClimbs={avoidStairsAndSteepClimbs}
        selectedIndex={selectedCandidateIndex}
        ariaLabel={
          walkPlan?.kind === 'sun-loop'
            ? 'Sun Loop candidates'
            : 'Sunny Route candidates'
        }
        emptyKind={walkPlan?.kind === 'sun-loop' ? 'Sun Loop' : 'Sunny Route'}
        onSelectCandidate={setSelectedCandidateIndex}
      />

      <footer className="sun-map-footer">
        <span>{attribution.lidar}</span>
        <span aria-hidden="true"> · </span>
        <span>{attribution.osm}</span>
      </footer>
    </div>
  );
}
