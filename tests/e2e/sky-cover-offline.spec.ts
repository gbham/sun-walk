import { expect, test, type Page } from '@playwright/test';

const USER_LAT = 38.713518;
const USER_LON = -9.138914;

// Lisbon equinox 2025-03-20 (Europe/Lisbon is UTC+0)
const LISBON_MIDDAY_ISO = '2025-03-20T12:00:00Z';

function buildStubOpenMeteoResponse(radiationByHourUtc: Record<number, number>) {
  const times: string[] = [];
  const directRadiationInstant: number[] = [];

  for (let hour = 0; hour < 24; hour++) {
    const hh = String(hour).padStart(2, '0');
    times.push(`2025-03-20T${hh}:00`);
    directRadiationInstant.push(radiationByHourUtc[hour] ?? 0);
  }

  return {
    latitude: 38.72,
    longitude: -9.14,
    hourly: {
      time: times,
      direct_radiation_instant: directRadiationInstant,
      direct_radiation: directRadiationInstant,
    },
  };
}

async function sampleMapCanvasColors(page: Page) {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>(
      'canvas.maplibregl-canvas',
    );
    if (!canvas) {
      throw new Error('MapLibre canvas not found');
    }

    const offscreen = document.createElement('canvas');
    offscreen.width = canvas.width;
    offscreen.height = canvas.height;
    const ctx = offscreen.getContext('2d');
    if (!ctx) {
      throw new Error('Could not create 2D context for canvas inspection');
    }

    ctx.drawImage(canvas, 0, 0);
    const { data } = ctx.getImageData(0, 0, offscreen.width, offscreen.height);

    let amberPixels = 0;
    let slatePixels = 0;

    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];
      if (a < 200) continue;

      // Amber (Sunlit, #f59e0b)
      if (r > 190 && g > 110 && g < 195 && b < 80) {
        amberPixels++;
      }
      // Slate (Shade, #475569)
      if (
        r >= 50 &&
        r <= 105 &&
        g >= 65 &&
        g <= 120 &&
        b >= 85 &&
        b <= 140 &&
        b > r + 10
      ) {
        slatePixels++;
      }
    }

    return { amberPixels, slatePixels };
  });
}

async function setScrubberValue(page: Page, timestampMs: number) {
  const scrubber = page.getByTestId('time-scrubber-input');
  await scrubber.evaluate((el, value) => {
    const input = el as HTMLInputElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )?.set;
    nativeSetter?.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, timestampMs);
}

test.describe('PWA UI seam — Sky Cover indicator and offline caching', () => {
  test('classifies Clear, Partly cloudy, and Overcast from Open-Meteo Lisbon centroid, shows non-blocking Overcast warning without altering scores or dimming map contrast, caches for 30 min, and leaks zero GPS', async ({
    context,
    page,
  }) => {
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ latitude: USER_LAT, longitude: USER_LON });
    await page.clock.install({ time: new Date(LISBON_MIDDAY_ISO) });

    const recordedRequests: Array<{
      url: string;
      headers: Record<string, string>;
      postData: string | null;
    }> = [];
    const openMeteoUrls: string[] = [];

    page.on('request', (req) => {
      recordedRequests.push({
        url: req.url(),
        headers: req.headers(),
        postData: req.postData(),
      });
    });

    // 12:00 UTC: ~570 W/m^2 (thin high cirrus / Clear, ~82% of clear-sky)
    // 13:00 UTC: ~310 W/m^2 (Partly cloudy, ~45% of clear-sky)
    // 14:00 UTC: ~45 W/m^2 (Overcast, ~7% of clear-sky)
    await page.route('https://api.open-meteo.com/v1/forecast**', async (route) => {
      openMeteoUrls.push(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          buildStubOpenMeteoResponse({
            8: 180,
            9: 340,
            10: 490,
            11: 560,
            12: 570,
            13: 310,
            14: 45,
            15: 40,
            16: 30,
            17: 20,
            18: 5,
          }),
        ),
      });
    });

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    // Open-Meteo was queried exactly once with Lisbon's fixed centroid
    expect(openMeteoUrls).toHaveLength(1);
    const queriedUrl = new URL(openMeteoUrls[0]);
    expect(queriedUrl.searchParams.get('latitude')).toBe('38.72');
    expect(queriedUrl.searchParams.get('longitude')).toBe('-9.14');

    // Midday (12:00 UTC, thin cirrus transmitting high direct irradiance) -> Clear, no Overcast warning
    await expect(page.getByTestId('sky-cover-badge')).toHaveText('Clear');
    await expect(page.getByTestId('sky-cover-overcast-warning')).toHaveCount(0);
    await expect(page.getByTestId('sky-cover-bar')).toBeVisible();
    expect(
      await page.getByTestId('sky-cover-slot').count(),
    ).toBeGreaterThanOrEqual(8);

    // Scrub to 13:00 UTC -> Partly cloudy, still no Overcast warning
    await setScrubberValue(page, Date.parse('2025-03-20T13:00:00Z'));
    await expect(page.getByTestId('sky-cover-badge')).toHaveText('Partly cloudy');
    await expect(page.getByTestId('sky-cover-overcast-warning')).toHaveCount(0);

    // Scrub to 14:00 UTC -> Overcast with clear non-blocking warning
    await setScrubberValue(page, Date.parse('2025-03-20T14:00:00Z'));
    await expect(page.getByTestId('sky-cover-badge')).toHaveText('Overcast');
    await expect(page.getByTestId('sky-cover-overcast-warning')).toBeVisible();
    await expect(page.getByTestId('sky-cover-overcast-warning')).toContainText(
      /overcast/i,
    );

    // Map street contrast (amber Sunlit & slate Shade) remains full and undimmed during Overcast
    await expect
      .poll(async () => {
        const sample = await sampleMapCanvasColors(page);
        return sample.amberPixels > 50 && sample.slatePixels > 50;
      })
      .toBe(true);

    // Planning a 15-minute Sun Loop is NOT blocked during Overcast and still computes geometric Sun Walk scores
    await page.getByTestId('sun-loop-preset-15').click();
    const cards = page.getByTestId('route-candidate-card');
    await expect(cards.first()).toBeVisible({ timeout: 10_000 });
    const overcastCardText = await cards.first().innerText();
    expect(overcastCardText).toMatch(/\d+%\s*sunlit/i);

    // Reload within 30 minutes -> serves Sky Cover from localStorage cache without refetching Open-Meteo
    await page.reload();
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });
    expect(openMeteoUrls).toHaveLength(1);
    await expect(page.getByTestId('sky-cover-badge')).toHaveText('Clear');

    // Verify zero outbound requests ever carried user GPS coordinates
    const forbiddenSubstrings = [
      String(USER_LAT),
      String(USER_LON),
      USER_LAT.toFixed(4),
      USER_LON.toFixed(4),
      USER_LAT.toFixed(3),
      USER_LON.toFixed(3),
    ];
    for (const req of recordedRequests) {
      const payload = [
        req.url,
        JSON.stringify(req.headers),
        req.postData ?? '',
      ].join(' ');
      for (const token of forbiddenSubstrings) {
        expect(payload).not.toContain(token);
      }
    }
  });

  test('caches app shell, basemap, and City Pack in a service worker so scrubbing and routing work offline and display Sky Cover unavailable (offline) when no forecast is cached', async ({
    context,
    page,
  }) => {
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ latitude: USER_LAT, longitude: USER_LON });
    await page.clock.install({ time: new Date(LISBON_MIDDAY_ISO) });

    // Simulate Open-Meteo unavailable so no forecast is cached in localStorage
    await page.route('https://api.open-meteo.com/v1/forecast**', async (route) => {
      await route.abort('failed');
    });

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    // Wait for the service worker to activate and finish caching the shell, basemap, and City Pack
    await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) {
        throw new Error('Service Worker API not available');
      }
      await navigator.serviceWorker.ready;
    });

    // Clear any localStorage forecast cache, then switch the browser completely offline
    await page.evaluate(() => localStorage.clear());
    await context.setOffline(true);

    // Reload the entire PWA while offline — must serve from Service Worker cache
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    // Time bar displays exact offline Sky Cover fallback message
    const unavailable = page.getByTestId('sky-cover-unavailable');
    await expect(unavailable).toBeVisible();
    await expect(unavailable).toContainText('Sky Cover unavailable (offline)');

    // Cached basemap and City Pack render full amber/slate Street Segments offline
    await expect
      .poll(async () => {
        const sample = await sampleMapCanvasColors(page);
        return sample.amberPixels > 50 && sample.slatePixels > 50;
      })
      .toBe(true);

    // Time scrubber repaints Street Segments offline
    const scrubber = page.getByTestId('time-scrubber-input');
    const maxTimestamp = Number(await scrubber.getAttribute('max'));
    await setScrubberValue(page, maxTimestamp);
    await expect
      .poll(async () => {
        const sample = await sampleMapCanvasColors(page);
        return sample.amberPixels === 0 && sample.slatePixels > 100;
      })
      .toBe(true);

    // Return to Leave now and plan a Sun Loop completely offline
    await page.getByTestId('leave-now-button').click();
    await page.getByTestId('sun-loop-preset-15').click();
    const cards = page.getByTestId('route-candidate-card');
    await expect(cards.first()).toBeVisible({ timeout: 10_000 });
    await expect(cards.first()).toContainText(/sunlit/i);

    await context.setOffline(false);
  });
});
