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
import { findNearestStreetSegment } from '../planner/segment-sun';
import {
  createSegmentSpatialIndex,
  type SegmentSpatialIndex,
} from '../planner/spatial-index';
import {
  isWithinLisbonBounds,
  LISBON_CENTER,
  type LocationFallbackReason,
} from '../location/lisbon-location';
import { ensurePmtilesProtocolRegistered } from '../map/pmtiles-protocol';
import {
  ACTIVE_ROUTE_SOURCE_ID,
  ACTIVE_STREET_SEGMENT_LAYER_ID,
  applyStreetSegmentSunStates,
  buildActiveRouteGeoJson,
  buildLiveGpsGeoJson,
  buildRouteEndpointsGeoJson,
  buildStaticStreetSegmentsGeoJson,
  buildSunnySideCuesGeoJson,
  createMutedBasemapStyle,
  LIVE_GPS_SOURCE_ID,
  ROUTE_ENDPOINTS_SOURCE_ID,
  STREET_SEGMENTS_LAYER_ID,
  STREET_SEGMENTS_SOURCE_ID,
  SUNNY_SIDE_CUES_SOURCE_ID,
} from '../map/sun-map-style';
import type {
  CityPackInfo,
  DaylightTimeline,
  PlaceSearchResult,
  StreetSegmentSunState,
  SunLoopDurationMinutes,
  SunLoopPlan,
  SunMapSnapshot,
  SunlitPlaceSuggestion,
  SunnyRoutePlan,
  SunnyRouteProfile,
  WalkCandidate,
} from '../planner/walk-planner';
import {
  createPlannerWorkerClient,
  PLANNER_WORKER_URL,
  type PlannerWorkerClient,
} from '../planner/worker-client';
import { warmServiceWorkerCache } from '../pwa/register-sw';
import {
  loadSkyCoverForecast,
  readCachedSkyCoverForecast,
  type SkyCoverState,
} from '../weather/sky-cover';
import { ActiveWalkBar } from './ActiveWalkBar';
import { FieldDebugPanel } from './FieldDebugPanel';
import { LocationFallbackNotice } from './LocationFallbackNotice';
import { PlaceSearchSheet, type SelectedPlace } from './PlaceSearchSheet';
import {
  RouteCandidatesTray,
  RouteModeToolbar,
  SunLoopPresetBar,
  type PickMode,
} from './SunnyRouteControls';
import { TimeScrubberBar, type DepartureMode } from './TimeScrubberBar';

const INITIAL_MAP_CENTER: [number, number] = [
  LISBON_CENTER.lon,
  LISBON_CENTER.lat,
];
const DEFAULT_MAP_ZOOM = 16.2;
const MINUTE_MS = 60_000;
const ACTIVE_CLOCK_TICK_MS = 1_000;
const GEOLOCATION_TIMEOUT_MS = 5_000;
const TAP_HIT_RADIUS_PX = 16;

interface RouteEndpointSelection {
  point: GeoPoint;
  name?: string;
}

type ActiveWalkState =
  | {
      kind: 'sunny-route';
      candidate: WalkCandidate;
      preferredProfile?: SunnyRouteProfile;
      startedAtMs: number;
      origin: GeoPoint;
      destination: RouteEndpointSelection;
    }
  | {
      kind: 'sun-loop';
      candidate: WalkCandidate;
      startedAtMs: number;
      originalStart: GeoPoint;
      targetDurationMinutes: SunLoopDurationMinutes;
    };

interface MapStatus {
  ready: boolean;
  error: string | null;
  sunlitCount: number;
  shadeCount: number;
  timestampMs: number | null;
}

const INITIAL_MAP_STATUS: MapStatus = {
  ready: false,
  error: null,
  sunlitCount: 0,
  shadeCount: 0,
  timestampMs: null,
};

function getSafeLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function computeRemainingLoopSeconds(
  targetDurationMinutes: SunLoopDurationMinutes,
  startedAtMs: number,
  currentMs: number,
): number {
  return Math.max(
    0,
    targetDurationMinutes * 60 - (currentMs - startedAtMs) / 1000,
  );
}

export function SunMap() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const workerRef = useRef<PlannerWorkerClient | null>(null);
  const packReadyRef = useRef(false);
  const packInfoRef = useRef<CityPackInfo | null>(null);
  const segmentIndexRef = useRef<SegmentSpatialIndex | null>(null);
  const previousSunlitRef = useRef<Uint8Array | null>(null);
  const snapshotRef = useRef<SunMapSnapshot | null>(null);
  const userSelectedSegmentRef = useRef(false);
  const userMovedMapRef = useRef(false);
  const paintInFlightRef = useRef(false);
  const pendingPaintTimestampRef = useRef<number | null>(null);
  const replanTimerRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);

  const [status, setStatus] = useState<MapStatus>(INITIAL_MAP_STATUS);
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0);
  const [daylightTimeline, setDaylightTimeline] =
    useState<DaylightTimeline | null>(null);
  const [nowTimestampMs, setNowTimestampMs] = useState<number>(() =>
    Date.now(),
  );
  const [selectedTimestampMs, setSelectedTimestampMs] = useState<number>(() =>
    Date.now(),
  );
  const [departureMode, setDepartureMode] =
    useState<DepartureMode>('leave-now');
  const [skyCoverState, setSkyCoverState] = useState<SkyCoverState>(() => {
    const cached = readCachedSkyCoverForecast(getSafeLocalStorage(), Date.now());
    return cached ? { status: 'ready', forecast: cached } : { status: 'loading' };
  });
  const [capAtSunset, setCapAtSunset] = useState(false);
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
  const [customOrigin, setCustomOrigin] =
    useState<RouteEndpointSelection | null>(null);
  const [destination, setDestination] =
    useState<RouteEndpointSelection | null>(null);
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
  const [activeWalk, setActiveWalk] = useState<ActiveWalkState | null>(null);
  const [replanning, setReplanning] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [searchTarget, setSearchTarget] = useState<PickMode | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<PlaceSearchResult[]>([]);
  const [sunlitSuggestions, setSunlitSuggestions] = useState<
    SunlitPlaceSuggestion[]
  >([]);

  const effectiveOrigin = customOrigin?.point ?? gpsOrigin;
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
    selectedTimestampMs,
    departureMode,
    capAtSunset,
    hasActiveWalk: activeWalk !== null,
  });
  routeSelectionRef.current = {
    pickMode,
    effectiveOrigin,
    destination,
    activeLoopMinutes,
    avoidStairsAndSteepClimbs,
    selectedTimestampMs,
    departureMode,
    capAtSunset,
    hasActiveWalk: activeWalk !== null,
  };

  const paintSnapshotOnMap = useCallback(
    (
      instance: maplibregl.Map,
      snapshot: SunMapSnapshot,
      waitForIdle: boolean,
    ) => {
      if (!instance.getSource(STREET_SEGMENTS_SOURCE_ID)) return;

      snapshotRef.current = snapshot;
      const { nextSunlit, sunlitCount } = applyStreetSegmentSunStates(
        instance,
        snapshot.segments,
        previousSunlitRef.current,
      );
      previousSunlitRef.current = nextSunlit;

      const applyStatus = () => {
        if (unmountedRef.current) return;
        setStatus({
          ready: true,
          error: null,
          sunlitCount,
          shadeCount: snapshot.segments.length - sunlitCount,
          timestampMs: snapshot.timestampMs,
        });
      };

      if (waitForIdle) {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(fallbackTimer);
          applyStatus();
        };
        const fallbackTimer = window.setTimeout(finish, 500);
        instance.once('idle', finish);
        instance.triggerRepaint();
      } else {
        applyStatus();
      }
    },
    [],
  );

  const paintAtTimestamp = useCallback(
    async (timestampMs: number, waitForIdle = false) => {
      const worker = workerRef.current;
      const instance = mapRef.current;
      if (!worker || !instance || !packReadyRef.current) return;

      if (paintInFlightRef.current) {
        pendingPaintTimestampRef.current = timestampMs;
        return;
      }

      paintInFlightRef.current = true;
      try {
        const snapshot = await worker.evaluateSunMap(timestampMs);
        if (unmountedRef.current) return;
        paintSnapshotOnMap(instance, snapshot, waitForIdle);
      } catch (err) {
        if (unmountedRef.current) return;
        setStatus((prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        }));
      } finally {
        paintInFlightRef.current = false;
        const queued = pendingPaintTimestampRef.current;
        if (queued !== null && !unmountedRef.current) {
          pendingPaintTimestampRef.current = null;
          void paintAtTimestamp(queued, false);
        }
      }
    },
    [paintSnapshotOnMap],
  );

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
    (
      origin: GeoPoint,
      dest: GeoPoint,
      avoidStairs: boolean,
      departureTimestampMs?: number,
    ) =>
      runWorkerPlan(async (worker) => ({
        kind: 'sunny-route',
        plan: await worker.planSunnyRoutes({
          origin,
          destination: dest,
          departureTimestampMs:
            departureTimestampMs ??
            routeSelectionRef.current.selectedTimestampMs,
          avoidStairsAndSteepClimbs: avoidStairs,
        }),
      })),
    [runWorkerPlan],
  );

  const requestSunLoopPlan = useCallback(
    (options: {
      origin: GeoPoint;
      targetDurationMinutes: SunLoopDurationMinutes;
      avoidStairs: boolean;
      departureTimestampMs?: number;
      capAtSunset?: boolean;
    }) =>
      runWorkerPlan(async (worker) => ({
        kind: 'sun-loop',
        plan: await worker.planSunLoops({
          origin: options.origin,
          targetDurationMinutes: options.targetDurationMinutes,
          departureTimestampMs:
            options.departureTimestampMs ??
            routeSelectionRef.current.selectedTimestampMs,
          avoidStairsAndSteepClimbs: options.avoidStairs,
          capAtSunset:
            options.capAtSunset ?? routeSelectionRef.current.capAtSunset,
        }),
      })),
    [runWorkerPlan],
  );

  const handleSelectLoopPreset = useCallback(
    (minutes: SunLoopDurationMinutes) => {
      const origin =
        effectiveOrigin ?? packInfoRef.current?.center ?? LISBON_CENTER;
      setActiveLoopMinutes(minutes);
      setCapAtSunset(false);
      setDestination(null);
      void requestSunLoopPlan({
        origin,
        targetDurationMinutes: minutes,
        avoidStairs: routeSelectionRef.current.avoidStairsAndSteepClimbs,
        departureTimestampMs: routeSelectionRef.current.selectedTimestampMs,
        capAtSunset: false,
      });
    },
    [effectiveOrigin, requestSunLoopPlan],
  );

  const handleToggleUntilSunset = useCallback(() => {
    setCapAtSunset((prev) => {
      const next = !prev;
      const {
        effectiveOrigin: currentOrigin,
        activeLoopMinutes: currentLoopMinutes,
        avoidStairsAndSteepClimbs: currentAvoidStairs,
        selectedTimestampMs: currentTs,
      } = routeSelectionRef.current;
      const origin =
        currentOrigin ?? packInfoRef.current?.center ?? LISBON_CENTER;
      const targetMinutes: SunLoopDurationMinutes = currentLoopMinutes ?? 30;
      setActiveLoopMinutes(targetMinutes);
      setDestination(null);
      void requestSunLoopPlan({
        origin,
        targetDurationMinutes: targetMinutes,
        avoidStairs: currentAvoidStairs,
        departureTimestampMs: currentTs,
        capAtSunset: next,
      });
      return next;
    });
  }, [requestSunLoopPlan]);

  const replanActiveWalkAt = useCallback(
    (timestampMs: number) => {
      const {
        effectiveOrigin: currentOrigin,
        destination: currentDest,
        activeLoopMinutes: currentLoopMinutes,
        avoidStairsAndSteepClimbs: currentAvoidStairs,
        capAtSunset: currentCapAtSunset,
      } = routeSelectionRef.current;

      if (currentLoopMinutes !== null) {
        const origin =
          currentOrigin ?? packInfoRef.current?.center ?? LISBON_CENTER;
        void requestSunLoopPlan({
          origin,
          targetDurationMinutes: currentLoopMinutes,
          avoidStairs: currentAvoidStairs,
          departureTimestampMs: timestampMs,
          capAtSunset: currentCapAtSunset,
        });
      } else if (currentOrigin && currentDest) {
        void requestRoutePlan(
          currentOrigin,
          currentDest.point,
          currentAvoidStairs,
          timestampMs,
        );
      }
    },
    [requestRoutePlan, requestSunLoopPlan],
  );

  const handleScrubTimestamp = useCallback(
    (timestampMs: number) => {
      setSelectedTimestampMs(timestampMs);
      setDepartureMode(
        daylightTimeline?.phase === 'post-sunset' ? 'preview' : 'later-today',
      );
      void paintAtTimestamp(timestampMs, false);

      if (replanTimerRef.current !== null) {
        window.clearTimeout(replanTimerRef.current);
      }
      replanTimerRef.current = window.setTimeout(() => {
        replanTimerRef.current = null;
        replanActiveWalkAt(timestampMs);
      }, 120);
    },
    [daylightTimeline?.phase, paintAtTimestamp, replanActiveWalkAt],
  );

  const handleLeaveNow = useCallback(() => {
    if (daylightTimeline?.phase === 'post-sunset') return;
    if (replanTimerRef.current !== null) {
      window.clearTimeout(replanTimerRef.current);
      replanTimerRef.current = null;
    }
    const now = Date.now();
    setNowTimestampMs(now);
    if (daylightTimeline?.phase === 'pre-dawn') {
      const snappedMs =
        daylightTimeline.firstSunlitTimestampMs ??
        daylightTimeline.sunriseTimestampMs ??
        now;
      setSelectedTimestampMs(snappedMs);
      setDepartureMode('later-today');
      void paintAtTimestamp(snappedMs, false);
      replanActiveWalkAt(snappedMs);
      return;
    }
    setSelectedTimestampMs(now);
    setDepartureMode('leave-now');
    void paintAtTimestamp(now, false);
    replanActiveWalkAt(now);
  }, [daylightTimeline, paintAtTimestamp, replanActiveWalkAt]);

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
        void requestSunLoopPlan({
          origin,
          targetDurationMinutes: currentLoopMinutes,
          avoidStairs: next,
        });
      } else if (currentOrigin && currentDest) {
        void requestRoutePlan(currentOrigin, currentDest.point, next);
      }
      return next;
    });
  }, [requestRoutePlan, requestSunLoopPlan]);

  const handleStartWalk = useCallback(() => {
    if (!walkPlan || !activeCandidate) return;
    const startedAtMs = Date.now();
    setNowMs(startedAtMs);

    if (walkPlan.kind === 'sun-loop') {
      const originalStart = walkPlan.plan.origin;
      setActiveWalk({
        kind: 'sun-loop',
        candidate: activeCandidate,
        startedAtMs,
        originalStart,
        targetDurationMinutes: walkPlan.plan.targetDurationMinutes,
      });
    } else if (destination) {
      const selected = walkPlan.plan.candidates[selectedCandidateIndex];
      setActiveWalk({
        kind: 'sunny-route',
        candidate: activeCandidate,
        preferredProfile: selected?.profile,
        startedAtMs,
        origin: walkPlan.plan.origin,
        destination,
      });
    }
  }, [walkPlan, activeCandidate, destination, selectedCandidateIndex]);

  const handleEndWalk = useCallback(() => {
    setActiveWalk(null);
    setReplanning(false);
  }, []);

  const handleReplanWalk = useCallback(async () => {
    const worker = workerRef.current;
    if (!worker || !packReadyRef.current || !activeWalk) return;

    const currentPosition =
      gpsOrigin ?? effectiveOrigin ?? packInfoRef.current?.center ?? LISBON_CENTER;
    const currentTimestampMs = Date.now();
    setNowMs(currentTimestampMs);
    setReplanning(true);

    try {
      const result =
        activeWalk.kind === 'sunny-route'
          ? await worker.replanWalk({
              kind: 'sunny-route',
              currentPosition,
              destination: activeWalk.destination.point,
              currentTimestampMs,
              preferredProfile: activeWalk.preferredProfile,
              avoidStairsAndSteepClimbs,
            })
          : await worker.replanWalk({
              kind: 'sun-loop',
              currentPosition,
              originalStart: activeWalk.originalStart,
              currentTimestampMs,
              remainingSeconds: computeRemainingLoopSeconds(
                activeWalk.targetDurationMinutes,
                activeWalk.startedAtMs,
                currentTimestampMs,
              ),
              avoidStairsAndSteepClimbs,
            });

      if (result.candidate) {
        const nextCandidate = result.candidate;
        setStatus((prev) => (prev.error ? { ...prev, error: null } : prev));
        setActiveWalk((prev) => {
          if (!prev) return null;
          if (prev.kind === 'sunny-route') {
            return {
              ...prev,
              origin: currentPosition,
              candidate: nextCandidate,
            };
          }
          return {
            ...prev,
            candidate: nextCandidate,
          };
        });
      } else {
        setStatus((prev) => ({
          ...prev,
          error:
            activeWalk.kind === 'sun-loop'
              ? 'Could not re-plan a Sun Loop return from your current location.'
              : 'Could not re-plan a Sunny Route from your current location.',
        }));
      }
    } catch (err) {
      setStatus((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setReplanning(false);
    }
  }, [activeWalk, gpsOrigin, effectiveOrigin, avoidStairsAndSteepClimbs]);

  useEffect(() => {
    if (!activeWalk || activeWalk.kind !== 'sun-loop') return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, ACTIVE_CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, [activeWalk]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    void bootstrapAttempt;
    let cancelled = false;
    unmountedRef.current = false;
    paintInFlightRef.current = false;
    pendingPaintTimestampRef.current = null;
    const workerClient = createPlannerWorkerClient();
    workerRef.current = workerClient;
    let refreshTimer: number | null = null;
    let watchId: number | null = null;
    let map: maplibregl.Map | null = null;

    function refreshSkyCover(nowMs: number): Promise<void> {
      return loadSkyCoverForecast({
        nowMs,
        isOnline: navigator.onLine !== false,
        storage: getSafeLocalStorage(),
      }).then((nextState) => {
        if (!cancelled) {
          setSkyCoverState(nextState);
        }
      });
    }

    const handleOnline = () => {
      void refreshSkyCover(Date.now());
    };
    window.addEventListener('online', handleOnline);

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
              : findNearestStreetSegment(
                  tappedPoint,
                  packInfo.segments,
                  segmentIndexRef.current ?? undefined,
                );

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
          hasActiveWalk,
        } = routeSelectionRef.current;

        if (hasActiveWalk) {
          return;
        }

        if (currentMode === 'origin' || !currentOrigin) {
          setCustomOrigin({ point: tappedPoint });
          setPickMode('destination');
          if (currentLoopMinutes !== null) {
            void requestSunLoopPlan({
              origin: tappedPoint,
              targetDurationMinutes: currentLoopMinutes,
              avoidStairs: currentAvoidStairs,
            });
          } else if (currentDest) {
            void requestRoutePlan(
              tappedPoint,
              currentDest.point,
              currentAvoidStairs,
            );
          }
        } else {
          setActiveLoopMinutes(null);
          setCapAtSunset(false);
          setDestination({ point: tappedPoint });
          void requestRoutePlan(currentOrigin, tappedPoint, currentAvoidStairs);
        }
      });
    }

    function applyFallback(reason: LocationFallbackReason) {
      setFallbackReason(reason);
      setNoticeDismissed(false);
    }

    function watchUserLocation(
      instance: maplibregl.Map,
      packInfo: CityPackInfo,
    ) {
      if (!('geolocation' in navigator)) {
        applyFallback('unavailable');
        return;
      }

      let hasCenteredOnGps = false;
      let outOfLisbonNotified = false;

      watchId = navigator.geolocation.watchPosition(
        (position) => {
          if (cancelled) return;
          // Keep user GPS strictly in memory; never persist or transmit it.
          const coords: GeoPoint = {
            lat: position.coords.latitude,
            lon: position.coords.longitude,
          };

          if (isWithinLisbonBounds(coords)) {
            outOfLisbonNotified = false;
            setGpsOrigin((prev) =>
              prev && prev.lat === coords.lat && prev.lon === coords.lon
                ? prev
                : coords,
            );
            setFallbackReason(null);
            if (!hasCenteredOnGps && !userMovedMapRef.current) {
              hasCenteredOnGps = true;
              instance.jumpTo({
                center: [coords.lon, coords.lat],
                zoom: DEFAULT_MAP_ZOOM,
              });
            }
            if (!userSelectedSegmentRef.current) {
              setActiveSegmentId(
                findNearestStreetSegment(
                  coords,
                  packInfo.segments,
                  segmentIndexRef.current ?? undefined,
                ),
              );
            }
          } else {
            setGpsOrigin((prev) => (prev === null ? prev : null));
            if (!outOfLisbonNotified) {
              outOfLisbonNotified = true;
              applyFallback('out-of-lisbon');
            }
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
          enableHighAccuracy: true,
          timeout: GEOLOCATION_TIMEOUT_MS,
          maximumAge: 0,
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
        const segmentIndex = createSegmentSpatialIndex(packInfo.segments);
        segmentIndexRef.current = segmentIndex;
        previousSunlitRef.current = null;
        const streetSource = instance.getSource(STREET_SEGMENTS_SOURCE_ID) as
          | GeoJSONSource
          | undefined;
        const streetGeometryUpload = streetSource
          ? streetSource.setData(
              buildStaticStreetSegmentsGeoJson(packInfo.segments),
              true,
            )
          : Promise.resolve();

        instance.jumpTo({
          center: [packInfo.center.lon, packInfo.center.lat],
          zoom: DEFAULT_MAP_ZOOM,
        });
        setActiveSegmentId(
          findNearestStreetSegment(
            packInfo.center,
            packInfo.segments,
            segmentIndex,
          ),
        );

        watchUserLocation(instance, packInfo);

        const bootNowMs = Date.now();
        const skyCoverPromise = refreshSkyCover(bootNowMs);

        const timeline = await workerClient.getDaylightTimeline(bootNowMs);
        if (cancelled) return;
        setDaylightTimeline(timeline);
        setNowTimestampMs(bootNowMs);

        let initialPaintMs = bootNowMs;
        if (timeline.phase === 'pre-dawn') {
          const snappedMs =
            timeline.firstSunlitTimestampMs ??
            timeline.sunriseTimestampMs ??
            bootNowMs;
          initialPaintMs = snappedMs;
          setDepartureMode('later-today');
          setSelectedTimestampMs(snappedMs);
        } else if (timeline.phase === 'post-sunset') {
          setDepartureMode('preview');
          setSelectedTimestampMs(timeline.sunsetTimestampMs ?? bootNowMs);
          initialPaintMs = bootNowMs;
        } else {
          setDepartureMode('leave-now');
          setSelectedTimestampMs(bootNowMs);
          initialPaintMs = bootNowMs;
        }

        await Promise.all([
          streetGeometryUpload,
          skyCoverPromise,
          warmServiceWorkerCache([
            assets.packUrl,
            assets.basemap.url,
            PLANNER_WORKER_URL,
          ]),
        ]);
        if (cancelled) return;

        await paintAtTimestamp(initialPaintMs, true);

        refreshTimer = window.setInterval(() => {
          const tickNowMs = Date.now();
          setNowTimestampMs(tickNowMs);
          void refreshSkyCover(tickNowMs);
          if (routeSelectionRef.current.departureMode === 'leave-now') {
            setSelectedTimestampMs(tickNowMs);
            void paintAtTimestamp(tickNowMs, false);
          }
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
      unmountedRef.current = true;
      paintInFlightRef.current = false;
      pendingPaintTimestampRef.current = null;
      packReadyRef.current = false;
      segmentIndexRef.current = null;
      previousSunlitRef.current = null;
      mapRef.current = null;
      if (refreshTimer !== null) {
        window.clearInterval(refreshTimer);
      }
      window.removeEventListener('online', handleOnline);
      if (replanTimerRef.current !== null) {
        window.clearTimeout(replanTimerRef.current);
      }
      if (watchId !== null && 'geolocation' in navigator) {
        navigator.geolocation.clearWatch(watchId);
      }
      workerClient.terminate();
      workerRef.current = null;
      map?.remove();
    };
  }, [bootstrapAttempt, paintAtTimestamp, requestRoutePlan, requestSunLoopPlan]);

  const handleRetryLoad = useCallback(() => {
    setStatus(INITIAL_MAP_STATUS);
    setBootstrapAttempt((prev) => prev + 1);
  }, []);

  const displayedCandidate = activeWalk ? activeWalk.candidate : activeCandidate;
  const displayedOrigin =
    activeWalk?.kind === 'sun-loop'
      ? activeWalk.originalStart
      : activeWalk?.kind === 'sunny-route'
        ? activeWalk.origin
        : effectiveOrigin;
  const displayedDestination =
    activeWalk?.kind === 'sunny-route'
      ? activeWalk.destination.point
      : activeWalk?.kind === 'sun-loop'
        ? null
        : (destination?.point ?? null);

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

    routeSource?.setData(buildActiveRouteGeoJson(displayedCandidate));
    cuesSource?.setData(buildSunnySideCuesGeoJson(displayedCandidate));
    endpointsSource?.setData(
      buildRouteEndpointsGeoJson(displayedOrigin, displayedDestination),
    );
  }, [
    displayedCandidate,
    displayedOrigin,
    displayedDestination,
    status.ready,
  ]);

  // Keep live GPS dot synchronized on the map without re-uploading route layers
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const liveGpsSource = map.getSource(LIVE_GPS_SOURCE_ID) as
      | GeoJSONSource
      | undefined;
    liveGpsSource?.setData(buildLiveGpsGeoJson(gpsOrigin));
  }, [gpsOrigin, status.ready]);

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
          .suggestSunlitPlaces({ near, timestampMs: selectedTimestampMs })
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
  }, [
    searchTarget,
    searchQuery,
    effectiveOrigin,
    selectedTimestampMs,
    status.ready,
  ]);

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
      const { avoidStairsAndSteepClimbs: currentAvoidStairs } =
        routeSelectionRef.current;
      if (searchTarget === 'origin') {
        setCustomOrigin({ point, name: place.name });
        setPickMode('destination');
        if (activeLoopMinutes !== null) {
          void requestSunLoopPlan({
            origin: point,
            targetDurationMinutes: activeLoopMinutes,
            avoidStairs: currentAvoidStairs,
          });
        } else if (destination) {
          void requestRoutePlan(point, destination.point, currentAvoidStairs);
        }
      } else if (searchTarget === 'destination') {
        setActiveLoopMinutes(null);
        setCapAtSunset(false);
        setDestination({ point, name: place.name });
        if (effectiveOrigin) {
          void requestRoutePlan(effectiveOrigin, point, currentAvoidStairs);
        } else {
          setPickMode('origin');
        }
      }
      setSearchTarget(null);
      setSearchQuery('');
    },
    [
      searchTarget,
      activeLoopMinutes,
      destination,
      effectiveOrigin,
      requestRoutePlan,
      requestSunLoopPlan,
    ],
  );

  const activeSegmentState: StreetSegmentSunState | undefined =
    activeSegmentId !== null
      ? snapshotRef.current?.segments[activeSegmentId]
      : undefined;

  const remainingDaylightMs =
    daylightTimeline?.sunsetTimestampMs != null
      ? daylightTimeline.sunsetTimestampMs - selectedTimestampMs
      : null;
  const showUntilSunsetChip =
    capAtSunset ||
    (walkPlan?.kind === 'sun-loop' &&
      activeCandidates.some((c) => c.crossesSunset)) ||
    (daylightTimeline?.phase === 'daylight' &&
      remainingDaylightMs !== null &&
      remainingDaylightMs > 0 &&
      remainingDaylightMs < 60 * MINUTE_MS);

  const remainingLoopSeconds =
    activeWalk?.kind === 'sun-loop'
      ? computeRemainingLoopSeconds(
          activeWalk.targetDurationMinutes,
          activeWalk.startedAtMs,
          nowMs,
        )
      : null;

  return (
    <div className="sun-walk-shell">
      <div
        ref={containerRef}
        className="sun-map-canvas"
        aria-label="Live Sunlit and Shade street map"
      />

      <div className="sun-map-top-stack">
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

          {!activeWalk && (
            <>
              <RouteModeToolbar
                pickMode={pickMode}
                hasCustomOrigin={customOrigin !== null}
                hasGpsOrigin={gpsOrigin !== null}
                hasDestination={destination !== null}
                originPlaceName={customOrigin?.name ?? null}
                destinationPlaceName={destination?.name ?? null}
                avoidStairsAndSteepClimbs={avoidStairsAndSteepClimbs}
                onSelectPickMode={setPickMode}
                onToggleAvoidStairs={handleToggleAvoidStairs}
                onOpenSearch={handleOpenSearch}
              />

              <SunLoopPresetBar
                activeMinutes={activeLoopMinutes}
                showUntilSunsetChip={showUntilSunsetChip}
                capAtSunset={capAtSunset}
                onSelectPreset={handleSelectLoopPreset}
                onToggleUntilSunset={handleToggleUntilSunset}
              />
            </>
          )}

          {status.ready && (
            <span className="sr-only" data-testid="sun-map-ready">
              Map ready
            </span>
          )}
          {status.error && (
            <div className="sun-map-error" role="alert">
              <span className="sun-map-error-text">{status.error}</span>
              {!status.ready && (
                <button
                  type="button"
                  className="sun-map-retry-btn"
                  data-testid="pack-retry-button"
                  onClick={handleRetryLoad}
                >
                  Retry
                </button>
              )}
            </div>
          )}
        </header>

        {!status.ready && !status.error && (
          <div
            className="pack-loading-pill"
            role="status"
            aria-live="polite"
            data-testid="pack-loading-pill"
          >
            <span className="pack-loading-spinner" aria-hidden="true" />
            <span>Loading City Pack…</span>
          </div>
        )}

        {fallbackReason !== null && !noticeDismissed && (
          <LocationFallbackNotice
            reason={fallbackReason}
            onDismiss={() => setNoticeDismissed(true)}
          />
        )}
      </div>

      <div className="sun-map-bottom-stack">
        <FieldDebugPanel
          activeSegmentId={activeSegmentId}
          activeSegmentState={activeSegmentState}
          snapshotTimestampMs={status.timestampMs}
        />

        {activeWalk ? (
          <ActiveWalkBar
            kind={activeWalk.kind}
            candidate={activeWalk.candidate}
            remainingLoopSeconds={remainingLoopSeconds}
            replanning={replanning}
            onReplan={() => void handleReplanWalk()}
            onEndWalk={handleEndWalk}
          />
        ) : (
          <>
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
              emptyKind={
                walkPlan?.kind === 'sun-loop' ? 'Sun Loop' : 'Sunny Route'
              }
              onSelectCandidate={setSelectedCandidateIndex}
              onStartWalk={handleStartWalk}
            />

            <TimeScrubberBar
              timeline={daylightTimeline}
              nowTimestampMs={nowTimestampMs}
              selectedTimestampMs={selectedTimestampMs}
              departureMode={departureMode}
              skyCoverState={skyCoverState}
              onLeaveNow={handleLeaveNow}
              onScrubTimestamp={handleScrubTimestamp}
            />
          </>
        )}

        <footer className="sun-map-footer">
          <span>{attribution.lidar}</span>
          <span aria-hidden="true"> · </span>
          <span>{attribution.osm}</span>
        </footer>
      </div>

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
    </div>
  );
}
