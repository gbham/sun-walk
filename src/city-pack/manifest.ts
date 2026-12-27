export const DEFAULT_MANIFEST_URL = '/city-pack-manifest.json';
export const DEFAULT_FIXTURE_PACK_URL = '/fixtures/lisbon-baixa.swpk';
export const DEFAULT_FIXTURE_BUILDINGS_URL =
  '/fixtures/lisbon-baixa-buildings.geojson';

export interface CityPackAttribution {
  lidar: string;
  osm: string;
  basemap?: string;
}

export const DEFAULT_ATTRIBUTION: CityPackAttribution = {
  lidar: 'Direção-Geral do Território (CC BY 4.0)',
  osm: '© OpenStreetMap contributors',
};

export interface CityPackManifest {
  schemaVersion: number;
  city: string;
  municipality: string;
  version: string;
  attribution?: Partial<CityPackAttribution>;
  pack: {
    url: string;
    sha256?: string;
    bytes?: number;
  };
  basemap?: {
    pmtilesUrl?: string | null;
    sha256?: string | null;
    bytes?: number | null;
    fallbackBuildingsUrl?: string;
  };
}

export type BasemapAsset =
  | { kind: 'pmtiles'; url: string }
  | { kind: 'geojson-buildings'; url: string };

export interface ResolvedCityPackAssets {
  packUrl: string;
  fallbackPackUrl: string;
  basemap: BasemapAsset;
  attribution: CityPackAttribution;
  version: string | null;
}

export interface ResolveCityPackOptions {
  manifestUrl?: string;
  fetchImpl?: typeof fetch;
}

function defaultAssets(): ResolvedCityPackAssets {
  return {
    packUrl: DEFAULT_FIXTURE_PACK_URL,
    fallbackPackUrl: DEFAULT_FIXTURE_PACK_URL,
    basemap: {
      kind: 'geojson-buildings',
      url: DEFAULT_FIXTURE_BUILDINGS_URL,
    },
    attribution: { ...DEFAULT_ATTRIBUTION },
    version: null,
  };
}

async function isPmtilesReachable(
  url: string,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(url, { method: 'HEAD' });
    if (!response.ok) return false;
    // Vite dev and Cloudflare Pages SPA fallbacks can return 200 text/html for missing files.
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
    return !contentType.includes('text/html');
  } catch {
    return false;
  }
}

export async function resolveCityPackAssets(
  options: ResolveCityPackOptions = {},
): Promise<ResolvedCityPackAssets> {
  const manifestUrl = options.manifestUrl ?? DEFAULT_MANIFEST_URL;
  const fetchImpl = options.fetchImpl ?? fetch;

  let manifest: CityPackManifest | null = null;
  try {
    const response = await fetchImpl(manifestUrl);
    if (response.ok) {
      const parsed: unknown = await response.json();
      if (parsed && typeof parsed === 'object' && 'pack' in parsed) {
        manifest = parsed as CityPackManifest;
      }
    }
  } catch {
    manifest = null;
  }

  if (!manifest) {
    return defaultAssets();
  }

  const fallbackBuildingsUrl =
    manifest.basemap?.fallbackBuildingsUrl || DEFAULT_FIXTURE_BUILDINGS_URL;
  const candidatePmtilesUrl = manifest.basemap?.pmtilesUrl ?? null;

  let basemap: BasemapAsset = {
    kind: 'geojson-buildings',
    url: fallbackBuildingsUrl,
  };
  if (
    candidatePmtilesUrl &&
    (await isPmtilesReachable(candidatePmtilesUrl, fetchImpl))
  ) {
    basemap = { kind: 'pmtiles', url: candidatePmtilesUrl };
  }

  return {
    packUrl: manifest.pack?.url || DEFAULT_FIXTURE_PACK_URL,
    fallbackPackUrl: DEFAULT_FIXTURE_PACK_URL,
    basemap,
    attribution: {
      lidar: manifest.attribution?.lidar || DEFAULT_ATTRIBUTION.lidar,
      osm: manifest.attribution?.osm || DEFAULT_ATTRIBUTION.osm,
      basemap: manifest.attribution?.basemap,
    },
    version: manifest.version ?? null,
  };
}

export async function fetchCityPackBuffer(
  assets: Pick<ResolvedCityPackAssets, 'packUrl' | 'fallbackPackUrl'>,
  fetchImpl: typeof fetch = fetch,
): Promise<ArrayBuffer> {
  try {
    const primary = await fetchImpl(assets.packUrl);
    if (primary.ok) {
      return await primary.arrayBuffer();
    }
  } catch {
    // Fall through to local fixture pack when available
  }

  if (assets.packUrl !== assets.fallbackPackUrl) {
    const fallback = await fetchImpl(assets.fallbackPackUrl);
    if (fallback.ok) {
      return await fallback.arrayBuffer();
    }
    throw new Error(
      `Failed to load City Pack from ${assets.packUrl} and fallback ${assets.fallbackPackUrl} (${fallback.status} ${fallback.statusText})`,
    );
  }

  throw new Error(`Failed to load City Pack from ${assets.packUrl}`);
}
