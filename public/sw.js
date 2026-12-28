const CACHE_NAME = 'sun-walk-pwa-v2';
const CORE_SHELL_URLS = [
  '/',
  '/manifest.webmanifest',
  '/city-pack-manifest.json',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
];

function isSameOriginUrl(url) {
  return url.origin === self.location.origin;
}

function isImmutableAssetPath(pathname) {
  return (
    pathname.startsWith('/assets/packs/') ||
    pathname.startsWith('/assets/basemaps/') ||
    pathname.startsWith('/fixtures/')
  );
}

async function matchCached(cache, request) {
  return (
    (await cache.match(request, { ignoreVary: true })) ||
    (await cache.match(request, { ignoreVary: true, ignoreSearch: true }))
  );
}

async function putIfOk(cache, key, response) {
  if (response.ok && response.status === 200) {
    await cache.put(key, response.clone());
  }
}

function extractModuleImports(source, baseUrl) {
  const urls = [];
  const importRegex =
    /(?:^|[\s;})])from\s+["']((?:\.{1,2}|\/)[^"'\s]+)["']|^import\s+["']((?:\.{1,2}|\/)[^"'\s]+)["']|new\s+URL\(\s*["']((?:\.{1,2}|\/)[^"'\s]+\.js)["']\s*,\s*import\.meta\.url\s*\)/gm;
  let match;
  while ((match = importRegex.exec(source)) !== null) {
    const specifier = match[1] || match[2] || match[3];
    if (!specifier) continue;
    try {
      const resolved = new URL(specifier, baseUrl);
      if (isSameOriginUrl(resolved)) {
        urls.push(resolved.toString());
      }
    } catch {
      // Ignore invalid specifiers
    }
  }
  return urls;
}

async function cacheUrlIfMissing(cache, rawUrl, visited = new Set()) {
  try {
    const resolved = new URL(rawUrl, self.location.origin);
    if (!isSameOriginUrl(resolved)) return;
    const key = resolved.toString();
    if (visited.has(key)) return;
    visited.add(key);

    let response = await cache.match(key, { ignoreVary: true });
    if (!response) {
      const fetched = await fetch(key, { cache: 'no-cache' });
      if (!fetched.ok || fetched.status !== 200) return;
      await putIfOk(cache, key, fetched);
      response = fetched;
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('javascript')) {
      const text = await response.clone().text();
      const childUrls = extractModuleImports(text, key);
      await Promise.all(
        childUrls.map((childUrl) => cacheUrlIfMissing(cache, childUrl, visited)),
      );
    }
  } catch {
    // Ignore individual precache misses while offline or during dev
  }
}

async function precacheShellAndCityPack() {
  const cache = await caches.open(CACHE_NAME);

  await Promise.all(
    CORE_SHELL_URLS.map((url) => cacheUrlIfMissing(cache, url)),
  );

  // Precache built script/style links referenced by index.html
  try {
    const shellResp = await cache.match(
      new URL('/', self.location.origin).toString(),
      { ignoreVary: true },
    );
    if (shellResp) {
      const html = await shellResp.text();
      const assetUrls = [];
      const attrRegex = /(?:src|href)=["']([^"']+)["']/g;
      let match;
      while ((match = attrRegex.exec(html)) !== null) {
        assetUrls.push(match[1]);
      }
      await Promise.all(
        assetUrls.map((url) => cacheUrlIfMissing(cache, url)),
      );
    }
  } catch {
    // Non-fatal
  }

  // Precache City Pack and basemap assets listed in city-pack-manifest.json
  try {
    const manifestResp = await cache.match(
      new URL('/city-pack-manifest.json', self.location.origin).toString(),
      { ignoreVary: true },
    );
    if (manifestResp) {
      const manifest = await manifestResp.json();
      const packUrls = [];
      if (manifest?.pack?.url) packUrls.push(manifest.pack.url);
      if (manifest?.basemap?.fallbackBuildingsUrl) {
        packUrls.push(manifest.basemap.fallbackBuildingsUrl);
      }
      if (manifest?.basemap?.pmtilesUrl) {
        packUrls.push(manifest.basemap.pmtilesUrl);
      }
      await Promise.all(
        packUrls.map((url) => cacheUrlIfMissing(cache, url)),
      );
    }
  } catch {
    // Non-fatal
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    precacheShellAndCityPack().then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'CACHE_URLS' || !Array.isArray(data.urls)) {
    return;
  }

  const work = caches
    .open(CACHE_NAME)
    .then((cache) =>
      Promise.all(data.urls.map((url) => cacheUrlIfMissing(cache, url))),
    )
    .finally(() => {
      event.ports?.[0]?.postMessage({ ok: true });
    });

  event.waitUntil(work);
});

async function buildRangeResponse(fullResponse, rangeHeader) {
  const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return fullResponse;
  }

  const buffer = await fullResponse.arrayBuffer();
  const total = buffer.byteLength;
  const start = Number(match[1]);
  const end = match[2] === '' ? total - 1 : Math.min(Number(match[2]), total - 1);

  if (start >= total || start > end) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}` },
    });
  }

  const slice = buffer.slice(start, end + 1);
  const headers = new Headers(fullResponse.headers);
  headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  headers.set('Content-Length', String(slice.byteLength));
  headers.set('Accept-Ranges', 'bytes');

  return new Response(slice, {
    status: 206,
    statusText: 'Partial Content',
    headers,
  });
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const rangeHeader = request.headers.get('range');
  const cached = await matchCached(cache, request.url);

  if (cached) {
    if (request.method === 'HEAD') {
      return new Response(null, {
        status: cached.status,
        statusText: cached.statusText,
        headers: cached.headers,
      });
    }
    if (rangeHeader) {
      return buildRangeResponse(cached.clone(), rangeHeader);
    }
    return cached;
  }

  const response = await fetch(request);
  if (request.method === 'GET' && !rangeHeader) {
    await putIfOk(cache, request.url, response);
  }
  return response;
}

async function networkFirst(request, isNavigation) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    await putIfOk(cache, request, response);
    return response;
  } catch (err) {
    const cached = await matchCached(cache, request);
    if (cached) {
      return cached;
    }
    if (isNavigation) {
      const shell = await cache.match(
        new URL('/', self.location.origin).toString(),
        { ignoreVary: true },
      );
      if (shell) {
        return shell;
      }
    }
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (!isSameOriginUrl(url)) {
    return;
  }

  if (
    isImmutableAssetPath(url.pathname) &&
    (request.method === 'GET' || request.method === 'HEAD')
  ) {
    event.respondWith(cacheFirst(request));
    return;
  }

  if (request.method !== 'GET') {
    return;
  }

  event.respondWith(networkFirst(request, request.mode === 'navigate'));
});
