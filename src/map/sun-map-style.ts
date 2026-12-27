import type { StyleSpecification } from 'maplibre-gl';
import type { StreetSegmentGeometry } from '../city-pack/format';
import type { StreetSegmentSunState } from '../planner/walk-planner';

export const SUNLIT_COLOR = '#f59e0b';
export const SHADE_COLOR = '#475569';
export const STREET_SEGMENTS_SOURCE_ID = 'street-segments';
export const STREET_SEGMENTS_LAYER_ID = 'street-segments-sun';
export const ACTIVE_STREET_SEGMENT_LAYER_ID = 'street-segments-active';

export interface StreetSegmentFeature {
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
}

export interface StreetSegmentFeatureCollection {
  type: 'FeatureCollection';
  features: StreetSegmentFeature[];
}

export function buildStreetSegmentsGeoJson(
  geometries: readonly StreetSegmentGeometry[],
  states: readonly StreetSegmentSunState[],
): StreetSegmentFeatureCollection {
  const features: StreetSegmentFeature[] = geometries.map((geom, index) => {
    const state = states[index] ?? {
      segmentId: geom.segmentId,
      sunlit: false,
      sunnySide: 'none' as const,
    };

    return {
      type: 'Feature',
      id: geom.segmentId,
      properties: {
        segmentId: geom.segmentId,
        sunlit: state.sunlit,
        sunnySide: state.sunnySide,
      },
      geometry: {
        type: 'LineString',
        coordinates: [
          [geom.start.lon, geom.start.lat],
          [geom.end.lon, geom.end.lat],
        ],
      },
    };
  });

  return {
    type: 'FeatureCollection',
    features,
  };
}

export function createMutedBasemapStyle(
  buildingsGeoJsonUrl: string,
): StyleSpecification {
  return {
    version: 8,
    sources: {
      buildings: {
        type: 'geojson',
        data: buildingsGeoJsonUrl,
      },
      [STREET_SEGMENTS_SOURCE_ID]: {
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
          'background-color': '#f2f0ec',
        },
      },
      {
        id: 'buildings-fill',
        type: 'fill',
        source: 'buildings',
        paint: {
          'fill-color': '#e2dfd9',
          'fill-opacity': 1,
        },
      },
      {
        id: 'buildings-outline',
        type: 'line',
        source: 'buildings',
        paint: {
          'line-color': '#d4d0c7',
          'line-width': 1,
        },
      },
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
            ['get', 'sunlit'],
            SUNLIT_COLOR,
            SHADE_COLOR,
          ],
          'line-width': 7,
        },
      },
    ],
  };
}
