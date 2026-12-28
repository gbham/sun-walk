import type { LayerSpecification, SourceSpecification, StyleSpecification } from 'maplibre-gl';
import type { GeoPoint, StreetSegmentGeometry } from '../city-pack/format';
import type { BasemapAsset } from '../city-pack/manifest';
import { hasSunnySideCue } from '../planner/segment-sun';
import type {
  StreetSegmentSunState,
  WalkCandidate,
} from '../planner/walk-planner';

export const SUNLIT_COLOR = '#f59e0b';
export const SHADE_COLOR = '#475569';
export const ACTIVE_ROUTE_SUNLIT_COLOR = '#fbbf24';
export const ACTIVE_ROUTE_SHADE_COLOR = '#334155';
export const SUNNY_SIDE_CUE_COLOR = '#fef08a';
export const LIVE_GPS_DOT_COLOR = '#2563eb';

export const STREET_SEGMENTS_SOURCE_ID = 'street-segments';
export const STREET_SEGMENTS_LAYER_ID = 'street-segments-sun';
export const ACTIVE_STREET_SEGMENT_LAYER_ID = 'street-segments-active';
export const ACTIVE_ROUTE_SOURCE_ID = 'active-route';
export const SUNNY_SIDE_CUES_SOURCE_ID = 'sunny-side-cues';
export const ROUTE_ENDPOINTS_SOURCE_ID = 'route-endpoints';
export const LIVE_GPS_SOURCE_ID = 'live-gps';

export interface StaticStreetSegmentFeature {
  type: 'Feature';
  id: number;
  properties: {
    segmentId: number;
  };
  geometry: {
    type: 'LineString';
    coordinates: [[number, number], [number, number]];
  };
}

export interface StaticStreetSegmentFeatureCollection {
  type: 'FeatureCollection';
  features: StaticStreetSegmentFeature[];
}

export interface ActiveRouteFeatureCollection {
  type: 'FeatureCollection';
  features: Array<{
    type: 'Feature';
    id: number;
    properties: {
      segmentId: number;
      sunlit: boolean;
      sunnySide: StreetSegmentSunState['sunnySide'];
    };
    geometry: {
      type: 'LineString';
      coordinates: [[number, number], [number, number]];
    };
  }>;
}

export interface SunnySideCuesFeatureCollection {
  type: 'FeatureCollection';
  features: Array<{
    type: 'Feature';
    id: number;
    properties: {
      segmentId: number;
      sunnySide: 'left' | 'right';
    };
    geometry: {
      type: 'LineString';
      coordinates: [[number, number], [number, number]];
    };
  }>;
}

export interface RouteEndpointsFeatureCollection {
  type: 'FeatureCollection';
  features: Array<{
    type: 'Feature';
    properties: {
      kind: 'origin' | 'destination';
    };
    geometry: {
      type: 'Point';
      coordinates: [number, number];
    };
  }>;
}

export interface LiveGpsFeatureCollection {
  type: 'FeatureCollection';
  features: Array<{
    type: 'Feature';
    properties: Record<string, never>;
    geometry: {
      type: 'Point';
      coordinates: [number, number];
    };
  }>;
}

export function buildStaticStreetSegmentsGeoJson(
  geometries: readonly StreetSegmentGeometry[],
): StaticStreetSegmentFeatureCollection {
  const features: StaticStreetSegmentFeature[] = new Array(geometries.length);
  for (let i = 0; i < geometries.length; i++) {
    const geom = geometries[i];
    features[i] = {
      type: 'Feature',
      id: geom.segmentId,
      properties: {
        segmentId: geom.segmentId,
      },
      geometry: {
        type: 'LineString',
        coordinates: [
          [geom.start.lon, geom.start.lat],
          [geom.end.lon, geom.end.lat],
        ],
      },
    };
  }

  return {
    type: 'FeatureCollection',
    features,
  };
}

export interface FeatureStateTarget {
  setFeatureState(
    feature: { source: string; id: number },
    state: { sunlit: boolean },
  ): void;
}

/**
 * Diffs previous vs next sunlit flags and calls MapLibre setFeatureState only
 * for Street Segments whose sunlit state changed (or all on first paint).
 */
export function applyStreetSegmentSunStates(
  target: FeatureStateTarget,
  states: readonly StreetSegmentSunState[],
  previousSunlit: Uint8Array | null,
): { nextSunlit: Uint8Array; updatedCount: number; sunlitCount: number } {
  const count = states.length;
  const isFirstPaint =
    previousSunlit === null || previousSunlit.length !== count;
  const nextSunlit = isFirstPaint ? new Uint8Array(count) : previousSunlit;
  let updatedCount = 0;
  let sunlitCount = 0;

  for (let i = 0; i < count; i++) {
    const seg = states[i];
    const nextVal = seg.sunlit ? 1 : 0;
    if (nextVal === 1) sunlitCount++;
    if (isFirstPaint || nextSunlit[i] !== nextVal) {
      nextSunlit[i] = nextVal;
      target.setFeatureState(
        { source: STREET_SEGMENTS_SOURCE_ID, id: seg.segmentId },
        { sunlit: seg.sunlit },
      );
      updatedCount++;
    }
  }

  return { nextSunlit, updatedCount, sunlitCount };
}

export function buildActiveRouteGeoJson(
  candidate: WalkCandidate | null,
): ActiveRouteFeatureCollection {
  if (!candidate) {
    return { type: 'FeatureCollection', features: [] };
  }

  return {
    type: 'FeatureCollection',
    features: candidate.steps.map((step, index) => ({
      type: 'Feature',
      id: index,
      properties: {
        segmentId: step.segmentId,
        sunlit: step.sunlit,
        sunnySide: step.sunnySide,
      },
      geometry: {
        type: 'LineString',
        coordinates: [
          [step.start.lon, step.start.lat],
          [step.end.lon, step.end.lat],
        ],
      },
    })),
  };
}

export function buildSunnySideCuesGeoJson(
  candidate: WalkCandidate | null,
): SunnySideCuesFeatureCollection {
  if (!candidate) {
    return { type: 'FeatureCollection', features: [] };
  }

  const features: SunnySideCuesFeatureCollection['features'] = [];
  for (let i = 0; i < candidate.steps.length; i++) {
    const step = candidate.steps[i];
    if (hasSunnySideCue(step.hasDualSidewalks, step.sunnySide)) {
      features.push({
        type: 'Feature',
        id: i,
        properties: {
          segmentId: step.segmentId,
          sunnySide: step.sunnySide,
        },
        geometry: {
          type: 'LineString',
          // Always canonical segment direction so MapLibre line-offset matches left/right
          coordinates: [
            [step.segmentStart.lon, step.segmentStart.lat],
            [step.segmentEnd.lon, step.segmentEnd.lat],
          ],
        },
      });
    }
  }

  return { type: 'FeatureCollection', features };
}

export function buildRouteEndpointsGeoJson(
  origin: GeoPoint | null,
  destination: GeoPoint | null,
): RouteEndpointsFeatureCollection {
  const features: RouteEndpointsFeatureCollection['features'] = [];
  if (origin) {
    features.push({
      type: 'Feature',
      properties: { kind: 'origin' },
      geometry: {
        type: 'Point',
        coordinates: [origin.lon, origin.lat],
      },
    });
  }
  if (destination) {
    features.push({
      type: 'Feature',
      properties: { kind: 'destination' },
      geometry: {
        type: 'Point',
        coordinates: [destination.lon, destination.lat],
      },
    });
  }
  return { type: 'FeatureCollection', features };
}

export function buildLiveGpsGeoJson(
  position: GeoPoint | null,
): LiveGpsFeatureCollection {
  if (!position) {
    return { type: 'FeatureCollection', features: [] };
  }
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'Point',
          coordinates: [position.lon, position.lat],
        },
      },
    ],
  };
}

const BASEMAP_BACKGROUND_COLOR = '#f2f0ec';
const BUILDING_FILL_COLOR = '#e2dfd9';
const BUILDING_OUTLINE_COLOR = '#d4d0c7';

export function createMutedBasemapStyle(
  basemap: string | BasemapAsset,
): StyleSpecification {
  const asset: BasemapAsset =
    typeof basemap === 'string'
      ? { kind: 'geojson-buildings', url: basemap }
      : basemap;

  const baseSources: Record<string, SourceSpecification> =
    asset.kind === 'pmtiles'
      ? {
          protomaps: {
            type: 'vector',
            url: `pmtiles://${asset.url}`,
          },
        }
      : {
          buildings: {
            type: 'geojson',
            data: asset.url,
          },
        };

  const baseLayers: LayerSpecification[] =
    asset.kind === 'pmtiles'
      ? [
          {
            id: 'protomaps-water',
            type: 'fill',
            source: 'protomaps',
            'source-layer': 'water',
            paint: {
              'fill-color': '#dde5eb',
            },
          },
          {
            id: 'protomaps-parks',
            type: 'fill',
            source: 'protomaps',
            'source-layer': 'landuse',
            paint: {
              'fill-color': '#e6ebe2',
              'fill-opacity': 0.7,
            },
          },
          {
            id: 'protomaps-roads',
            type: 'line',
            source: 'protomaps',
            'source-layer': 'roads',
            paint: {
              'line-color': '#e7e3dc',
              'line-width': 1.5,
            },
          },
          {
            id: 'protomaps-buildings-fill',
            type: 'fill',
            source: 'protomaps',
            'source-layer': 'buildings',
            paint: {
              'fill-color': BUILDING_FILL_COLOR,
              'fill-opacity': 1,
            },
          },
          {
            id: 'protomaps-buildings-outline',
            type: 'line',
            source: 'protomaps',
            'source-layer': 'buildings',
            paint: {
              'line-color': BUILDING_OUTLINE_COLOR,
              'line-width': 1,
            },
          },
        ]
      : [
          {
            id: 'buildings-fill',
            type: 'fill',
            source: 'buildings',
            paint: {
              'fill-color': BUILDING_FILL_COLOR,
              'fill-opacity': 1,
            },
          },
          {
            id: 'buildings-outline',
            type: 'line',
            source: 'buildings',
            paint: {
              'line-color': BUILDING_OUTLINE_COLOR,
              'line-width': 1,
            },
          },
        ];

  return {
    version: 8,
    sources: {
      ...baseSources,
      [STREET_SEGMENTS_SOURCE_ID]: {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [],
        },
      },
      [ACTIVE_ROUTE_SOURCE_ID]: {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [],
        },
      },
      [SUNNY_SIDE_CUES_SOURCE_ID]: {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [],
        },
      },
      [ROUTE_ENDPOINTS_SOURCE_ID]: {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [],
        },
      },
      [LIVE_GPS_SOURCE_ID]: {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [],
        },
      },
    },
    layers: [
      {
        id: 'basemap-background',
        type: 'background',
        paint: {
          'background-color': BASEMAP_BACKGROUND_COLOR,
        },
      },
      ...baseLayers,
      {
        id: 'street-segments-casing',
        type: 'line',
        source: STREET_SEGMENTS_SOURCE_ID,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-color': '#faf9f6',
          'line-width': 10,
        },
      },
      {
        id: ACTIVE_STREET_SEGMENT_LAYER_ID,
        type: 'line',
        source: STREET_SEGMENTS_SOURCE_ID,
        filter: ['==', ['get', 'segmentId'], -1],
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-color': '#0f172a',
          'line-width': 13,
          'line-opacity': 0.85,
        },
      },
      {
        id: STREET_SEGMENTS_LAYER_ID,
        type: 'line',
        source: STREET_SEGMENTS_SOURCE_ID,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-color': [
            'case',
            ['boolean', ['feature-state', 'sunlit'], false],
            SUNLIT_COLOR,
            SHADE_COLOR,
          ],
          'line-width': 7,
        },
      },
      {
        id: 'active-route-casing',
        type: 'line',
        source: ACTIVE_ROUTE_SOURCE_ID,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-color': '#0f172a',
          'line-width': 13,
          'line-opacity': 0.9,
        },
      },
      {
        id: 'active-route-line',
        type: 'line',
        source: ACTIVE_ROUTE_SOURCE_ID,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-color': [
            'case',
            ['get', 'sunlit'],
            ACTIVE_ROUTE_SUNLIT_COLOR,
            ACTIVE_ROUTE_SHADE_COLOR,
          ],
          'line-width': 8,
        },
      },
      {
        id: 'sunny-side-cues-line',
        type: 'line',
        source: SUNNY_SIDE_CUES_SOURCE_ID,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
        },
        paint: {
          'line-color': SUNNY_SIDE_CUE_COLOR,
          'line-width': 3.5,
          'line-dasharray': [2, 1.5],
          'line-offset': [
            'match',
            ['get', 'sunnySide'],
            'left',
            -8,
            'right',
            8,
            0,
          ],
        },
      },
      {
        id: 'route-endpoints-circle',
        type: 'circle',
        source: ROUTE_ENDPOINTS_SOURCE_ID,
        paint: {
          'circle-radius': 7,
          'circle-color': [
            'match',
            ['get', 'kind'],
            'origin',
            '#0284c7',
            '#dc2626',
          ],
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 2.5,
        },
      },
      {
        id: 'live-gps-halo',
        type: 'circle',
        source: LIVE_GPS_SOURCE_ID,
        paint: {
          'circle-radius': 15,
          'circle-color': LIVE_GPS_DOT_COLOR,
          'circle-opacity': 0.22,
        },
      },
      {
        id: 'live-gps-dot',
        type: 'circle',
        source: LIVE_GPS_SOURCE_ID,
        paint: {
          'circle-radius': 7.5,
          'circle-color': LIVE_GPS_DOT_COLOR,
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 2.5,
        },
      },
    ],
  };
}
