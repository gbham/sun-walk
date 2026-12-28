const SW_URL = '/sw.js';

export function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return Promise.resolve(null);
  }
  return navigator.serviceWorker.register(SW_URL).catch(() => null);
}

/**
 * Ensures same-origin shell, worker, basemap, and City Pack resources loaded during
 * initial boot (potentially before the service worker claimed this client) are stored
 * in Cache Storage for offline reload.
 */
export async function warmServiceWorkerCache(
  extraUrls: readonly string[] = [],
): Promise<void> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }
  if (navigator.onLine === false) {
    return;
  }

  try {
    const registration = await navigator.serviceWorker.ready;
    const worker =
      navigator.serviceWorker.controller ?? registration.active ?? null;
    if (!worker) return;

    const origin = window.location.origin;
    const urlSet = new Set<string>([window.location.href]);

    if (typeof performance !== 'undefined' && performance.getEntriesByType) {
      for (const entry of performance.getEntriesByType('resource')) {
        if (entry.name.startsWith(origin)) {
          urlSet.add(entry.name);
        }
      }
    }

    for (const raw of extraUrls) {
      try {
        const resolved = new URL(raw, origin);
        if (resolved.origin === origin) {
          urlSet.add(resolved.toString());
        }
      } catch {
        // Ignore malformed URLs
      }
    }

    const urls = Array.from(urlSet);
    if (urls.length === 0) return;

    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      const timeout = window.setTimeout(resolve, 4_000);
      channel.port1.onmessage = () => {
        window.clearTimeout(timeout);
        resolve();
      };
      worker.postMessage({ type: 'CACHE_URLS', urls }, [channel.port2]);
    });
  } catch {
    // Non-fatal: app stays usable even if service worker messaging is unavailable
  }
}
