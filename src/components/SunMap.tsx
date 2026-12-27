import { useEffect, useRef, useState } from 'react';
import maplibregl, { type GeoJSONSource } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import {
  buildStreetSegmentsGeoJson,
  createMutedBasemapStyle,
  STREET_SEGMENTS_SOURCE_ID,
} from '../map/sun-map-style';
import type { CityPackInfo, SunMapSnapshot } from '../planner/walk-planner';
import { createPlannerWorkerClient } from '../planner/worker-client';

const FIXTURE_PACK_URL = '/fixtures/lisbon-baixa.swpk';
const FIXTURE_BUILDINGS_URL = '/fixtures/lisbon-baixa-buildings.geojson';
const LISBON_CENTER: [number, number] = [-9.1369, 38.7117];
const MINUTE_MS = 60_000;

interface MapStatus {
  ready: boolean;
  error: string | null;
  sunlitCount: number;
  shadeCount: number;
  solarElevationDeg: number | null;
}

export function SunMap() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<MapStatus>({
    ready: false,
    error: null,
    sunlitCount: 0,
    shadeCount: 0,
    solarElevationDeg: null,
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    const workerClient = createPlannerWorkerClient();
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

    const mapLoaded = new Promise<void>((resolve) => {
      if (map.isStyleLoaded()) {
        resolve();
      } else {
        map.once('load', () => resolve());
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
          solarElevationDeg: snapshot.solarElevationDeg,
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
      if (refreshTimer !== null) {
        window.clearInterval(refreshTimer);
      }
      workerClient.terminate();
      map.remove();
    };
  }, []);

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

      <footer className="sun-map-footer">
        <span>Direção-Geral do Território (CC BY 4.0)</span>
        <span aria-hidden="true"> · </span>
        <span>© OpenStreetMap contributors</span>
      </footer>
    </div>
  );
}
