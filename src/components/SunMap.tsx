import { useEffect, useRef, useState } from 'react';
import maplibregl, { type GeoJSONSource } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { GeoPoint } from '../city-pack/format';
import {
  findNearestStreetSegment,
  formatFieldDebugLog,
  type ObservedSunState,
} from '../debug/field-debug';
import {
  getLocationFallbackMessage,
  isWithinLisbonBounds,
  LISBON_CENTER,
  type LocationFallbackReason,
} from '../location/lisbon-location';
import {
  ACTIVE_STREET_SEGMENT_LAYER_ID,
  buildStreetSegmentsGeoJson,
  createMutedBasemapStyle,
  STREET_SEGMENTS_LAYER_ID,
  STREET_SEGMENTS_SOURCE_ID,
} from '../map/sun-map-style';
import type {
  CityPackInfo,
  StreetSegmentSunState,
  SunMapSnapshot,
} from '../planner/walk-planner';
import { createPlannerWorkerClient } from '../planner/worker-client';

const FIXTURE_PACK_URL = '/fixtures/lisbon-baixa.swpk';
const FIXTURE_BUILDINGS_URL = '/fixtures/lisbon-baixa-buildings.geojson';
const INITIAL_MAP_CENTER: [number, number] = [
  LISBON_CENTER.lon,
  LISBON_CENTER.lat,
];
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
  const packInfoRef = useRef<CityPackInfo | null>(null);
  const snapshotRef = useRef<SunMapSnapshot | null>(null);
  // Keep user GPS strictly in memory; never persist or transmit it.
  const userLocationRef = useRef<GeoPoint | null>(null);
  const userSelectedSegmentRef = useRef(false);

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
  const [debugOpen, setDebugOpen] = useState(false);
  const [observedState, setObservedState] =
    useState<ObservedSunState>('sunlit');
  const [observedNote, setObservedNote] = useState('');
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !map.isStyleLoaded() || !map.getLayer(ACTIVE_STREET_SEGMENT_LAYER_ID)) {
      return;
    }
    map.setFilter(ACTIVE_STREET_SEGMENT_LAYER_ID, [
      '==',
      ['get', 'segmentId'],
      activeSegmentId ?? -1,
    ]);
  }, [activeSegmentId, status.ready]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    const workerClient = createPlannerWorkerClient();
    let refreshTimer: number | null = null;

    const map = new maplibregl.Map({
      container,
      style: createMutedBasemapStyle(FIXTURE_BUILDINGS_URL),
      center: INITIAL_MAP_CENTER,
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
      const packInfo = packInfoRef.current;
      if (!packInfo) return;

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
          : findNearestStreetSegment(
              { lat: event.lngLat.lat, lon: event.lngLat.lng },
              packInfo.segments,
            );

      if (nextSegmentId !== null) {
        userSelectedSegmentRef.current = true;
        setActiveSegmentId(nextSegmentId);
        setCopyFeedback(null);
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

    function requestUserLocation(packInfo: CityPackInfo) {
      if (!('geolocation' in navigator)) {
        userLocationRef.current = null;
        setFallbackReason('unavailable');
        setNoticeDismissed(false);
        return;
      }

      navigator.geolocation.getCurrentPosition(
        (position) => {
          if (cancelled) return;
          const coords: GeoPoint = {
            lat: position.coords.latitude,
            lon: position.coords.longitude,
          };

          if (isWithinLisbonBounds(coords)) {
            userLocationRef.current = coords;
            setFallbackReason(null);
            map.jumpTo({ center: [coords.lon, coords.lat], zoom: 16.2 });
            if (!userSelectedSegmentRef.current) {
              setActiveSegmentId(
                findNearestStreetSegment(coords, packInfo.segments),
              );
            }
          } else {
            userLocationRef.current = null;
            setFallbackReason('out-of-lisbon');
            setNoticeDismissed(false);
            map.jumpTo({
              center: [packInfo.center.lon, packInfo.center.lat],
              zoom: 16.2,
            });
          }
        },
        (error) => {
          if (cancelled) return;
          userLocationRef.current = null;
          const reason: LocationFallbackReason =
            error.code === error.PERMISSION_DENIED
              ? 'permission-denied'
              : 'unavailable';
          setFallbackReason(reason);
          setNoticeDismissed(false);
          map.jumpTo({
            center: [packInfo.center.lon, packInfo.center.lat],
            zoom: 16.2,
          });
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

        packInfoRef.current = packInfo;
        map.jumpTo({
          center: [packInfo.center.lon, packInfo.center.lat],
          zoom: 16.2,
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
      mapRef.current = null;
      if (refreshTimer !== null) {
        window.clearInterval(refreshTimer);
      }
      workerClient.terminate();
      map.remove();
    };
  }, []);

  const activeSegmentState: StreetSegmentSunState | undefined =
    activeSegmentId !== null
      ? snapshotRef.current?.segments[activeSegmentId]
      : undefined;

  async function handleCopyDebugLog() {
    if (activeSegmentId === null) {
      setCopyFeedback('Tap a Street Segment first.');
      return;
    }

    const payload = formatFieldDebugLog({
      segmentId: activeSegmentId,
      timestampMs: status.timestampMs ?? Date.now(),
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
    <div className="sun-walk-shell">
      <div
        ref={containerRef}
        className="sun-map-canvas"
        aria-label="Live Sunlit and Shade street map"
      />

      <header className="sun-map-hud">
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
        <aside
          className="location-fallback-notice"
          role="status"
          data-testid="location-fallback-notice"
          data-reason={fallbackReason}
        >
          <p className="location-fallback-text">
            {getLocationFallbackMessage(fallbackReason)}
          </p>
          <button
            type="button"
            className="location-fallback-dismiss"
            aria-label="Dismiss notice"
            onClick={() => setNoticeDismissed(true)}
          >
            Dismiss
          </button>
        </aside>
      )}

      {debugOpen && (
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
              onClick={() => setDebugOpen(false)}
            >
              ×
            </button>
          </div>
          <div className="field-debug-meta">
            <span>
              {status.timestampMs !== null
                ? new Date(status.timestampMs).toISOString()
                : '—'}
            </span>
            {activeSegmentState && (
              <span>
                Model:{' '}
                {activeSegmentState.sunlit
                  ? `Sunlit (${activeSegmentState.sunnySide})`
                  : 'Shade'}
              </span>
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
        aria-expanded={debugOpen}
        onClick={() => {
          setDebugOpen((prev) => !prev);
          setCopyFeedback(null);
        }}
      >
        Field debug
      </button>

      <footer className="sun-map-footer">
        <span>Direção-Geral do Território (CC BY 4.0)</span>
        <span aria-hidden="true"> · </span>
        <span>© OpenStreetMap contributors</span>
      </footer>
    </div>
  );
}
