import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FIXTURE_BUILDINGS_URL,
  DEFAULT_FIXTURE_PACK_URL,
  fetchCityPackBuffer,
  resolveCityPackAssets,
} from '../../src/city-pack/manifest';
import {
  createMutedBasemapStyle,
  STREET_SEGMENTS_LAYER_ID,
} from '../../src/map/sun-map-style';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('City Pack manifest & muted PMTiles basemap seam', () => {
  it('loads versioned immutable City Pack and PMTiles basemap when both are available', async () => {
    const manifest = {
      schemaVersion: 1,
      city: 'lisbon',
      municipality: 'Concelho de Lisboa',
      version: '2025.03',
      attribution: {
        lidar: 'Direção-Geral do Território (CC BY 4.0)',
        osm: '© OpenStreetMap contributors',
        basemap: 'Protomaps · © OpenStreetMap contributors',
      },
      pack: {
        url: '/assets/packs/lisbon-2025.03-a1b2c3d4.swpk',
      },
      basemap: {
        pmtilesUrl: '/assets/basemaps/lisbon-muted-2025.03-99887766.pmtiles',
        fallbackBuildingsUrl: DEFAULT_FIXTURE_BUILDINGS_URL,
      },
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/city-pack-manifest.json') {
        return jsonResponse(manifest);
      }
      if (
        url === '/assets/basemaps/lisbon-muted-2025.03-99887766.pmtiles' &&
        init?.method === 'HEAD'
      ) {
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 404 });
    });

    const assets = await resolveCityPackAssets({ fetchImpl: fetchMock });

    expect(assets.packUrl).toBe('/assets/packs/lisbon-2025.03-a1b2c3d4.swpk');
    expect(assets.basemap).toEqual({
      kind: 'pmtiles',
      url: '/assets/basemaps/lisbon-muted-2025.03-99887766.pmtiles',
    });
    expect(assets.attribution.lidar).toBe(
      'Direção-Geral do Território (CC BY 4.0)',
    );
    expect(assets.attribution.osm).toBe('© OpenStreetMap contributors');
    expect(assets.version).toBe('2025.03');
  });

  it('falls back seamlessly to local GeoJSON buildings when PMTiles asset is absent in dev/CI', async () => {
    const manifest = {
      schemaVersion: 1,
      city: 'lisbon',
      municipality: 'Concelho de Lisboa',
      version: '2025.03',
      attribution: {
        lidar: 'Direção-Geral do Território (CC BY 4.0)',
        osm: '© OpenStreetMap contributors',
      },
      pack: {
        url: '/assets/packs/lisbon-2025.03-a1b2c3d4.swpk',
      },
      basemap: {
        pmtilesUrl: '/assets/basemaps/lisbon-muted-2025.03-missing.pmtiles',
        fallbackBuildingsUrl: DEFAULT_FIXTURE_BUILDINGS_URL,
      },
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/city-pack-manifest.json') {
        return jsonResponse(manifest);
      }
      return new Response(null, { status: 404 });
    });

    const assets = await resolveCityPackAssets({ fetchImpl: fetchMock });

    expect(assets.basemap).toEqual({
      kind: 'geojson-buildings',
      url: DEFAULT_FIXTURE_BUILDINGS_URL,
    });
    expect(assets.attribution.lidar).toContain('CC BY 4.0');
    expect(assets.attribution.osm).toContain('OpenStreetMap');
  });

  it('falls back to GeoJSON when SPA dev/Pages server returns 200 text/html for missing PMTiles', async () => {
    const manifest = {
      schemaVersion: 1,
      city: 'lisbon',
      municipality: 'Concelho de Lisboa',
      version: '2025.03',
      pack: { url: DEFAULT_FIXTURE_PACK_URL },
      basemap: {
        pmtilesUrl: '/assets/basemaps/lisbon-muted-missing.pmtiles',
        fallbackBuildingsUrl: DEFAULT_FIXTURE_BUILDINGS_URL,
      },
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/city-pack-manifest.json') {
        return jsonResponse(manifest);
      }
      if (init?.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return new Response(null, { status: 404 });
    });

    const assets = await resolveCityPackAssets({ fetchImpl: fetchMock });
    expect(assets.basemap).toEqual({
      kind: 'geojson-buildings',
      url: DEFAULT_FIXTURE_BUILDINGS_URL,
    });
  });

  it('falls back to local fixture pack when manifest or versioned pack binary is missing', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === DEFAULT_FIXTURE_PACK_URL) {
        return new Response(new Uint8Array([0x53, 0x57, 0x50, 0x4b]), {
          status: 200,
        });
      }
      return new Response(null, { status: 404 });
    });

    const assets = await resolveCityPackAssets({ fetchImpl: fetchMock });
    expect(assets.packUrl).toBe(DEFAULT_FIXTURE_PACK_URL);
    expect(assets.basemap).toEqual({
      kind: 'geojson-buildings',
      url: DEFAULT_FIXTURE_BUILDINGS_URL,
    });

    const buffer = await fetchCityPackBuffer(
      {
        packUrl: '/assets/packs/missing.swpk',
        fallbackPackUrl: DEFAULT_FIXTURE_PACK_URL,
      },
      fetchMock,
    );
    expect(new Uint8Array(buffer)).toEqual(new Uint8Array([0x53, 0x57, 0x50, 0x4b]));
  });

  it('builds a muted Protomaps PMTiles vector style underneath the Street Segments overlay', () => {
    const style = createMutedBasemapStyle({
      kind: 'pmtiles',
      url: '/assets/basemaps/lisbon-muted-2025.03-99887766.pmtiles',
    });

    const protomapsSource = style.sources?.protomaps;
    expect(protomapsSource).toEqual({
      type: 'vector',
      url: 'pmtiles:///assets/basemaps/lisbon-muted-2025.03-99887766.pmtiles',
    });

    const layerIds = style.layers.map((layer) => layer.id);
    expect(layerIds).toContain('protomaps-water');
    expect(layerIds).toContain('protomaps-buildings-fill');
    expect(layerIds).toContain(STREET_SEGMENTS_LAYER_ID);
    expect(layerIds.indexOf('protomaps-buildings-fill')).toBeLessThan(
      layerIds.indexOf(STREET_SEGMENTS_LAYER_ID),
    );
  });
});
