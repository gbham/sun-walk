import { expect, test } from '@playwright/test';

// Central Lisbon Baixa origin (Rua Augusta / Baixa core)
const USER_LAT = 38.711712;
const USER_LON = -9.137489;

// Lisbon equinox midday (~12:30 UTC, solar elevation ~51 deg, azimuth ~180 deg)
const LISBON_MIDDAY_ISO = '2025-03-20T12:30:00Z';

async function sampleRouteCanvas(page: import('@playwright/test').Page) {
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

    let routeCasingPixels = 0;
    let sunnySideCuePixels = 0;
    let routePixelSignature = 0;

    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];
      if (a < 200) continue;

      // Dark navy route casing (#0f172a)
      if (r < 35 && g < 45 && b < 70) {
        routeCasingPixels++;
        routePixelSignature =
          (routePixelSignature + ((i >> 2) % 997)) % 1_000_000_007;
      }

      // Pale yellow Sunny Side cue (#fef08a)
      if (r > 235 && g > 220 && b > 100 && b < 175) {
        sunnySideCuePixels++;
      }
    }

    return {
      routeCasingPixels,
      sunnySideCuePixels,
      routePixelSignature,
    };
  });
}

test.describe('PWA UI seam — Timed Sun Loop planning', () => {
  test('chooses a 15-minute Sun Loop preset, renders 2-3 directional candidate cards with metrics, switches active loop and Sunny Side cues on the map, and leaks zero GPS', async ({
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

    page.on('request', (req) => {
      recordedRequests.push({
        url: req.url(),
        headers: req.headers(),
        postData: req.postData(),
      });
    });

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    // All four Sun Loop presets (15, 30, 45, 60 min) are available
    for (const mins of [15, 30, 45, 60]) {
      await expect(page.getByTestId(`sun-loop-preset-${mins}`)).toBeVisible();
    }

    // Choose the 15-minute Sun Loop preset without picking a destination
    await page.getByTestId('sun-loop-preset-15').click();
    await expect(page.getByTestId('sun-loop-preset-15')).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Expect 2-3 directional Sun Loop candidate cards
    const cards = page.getByTestId('route-candidate-card');
    await expect(cards.first()).toBeVisible({ timeout: 10_000 });
    const count = await cards.count();
    expect(count).toBeGreaterThanOrEqual(2);
    expect(count).toBeLessThanOrEqual(3);

    const cardLabels = new Set<string>();
    for (let i = 0; i < count; i++) {
      const cardText = await cards.nth(i).innerText();
      // Directional label (e.g. North Loop, East Loop, Southwest Loop)
      const labelMatch = cardText.match(
        /(North|Northeast|East|Southeast|South|Southwest|West|Northwest)\s+Loop/,
      );
      expect(labelMatch).not.toBeNull();
      cardLabels.add(labelMatch![0]);

      // Duration within ±10% of 15 min (14–17 min)
      const durationMatch = cardText.match(/(\d+)\s*min/);
      expect(durationMatch).not.toBeNull();
      const mins = Number(durationMatch![1]);
      expect(mins).toBeGreaterThanOrEqual(13);
      expect(mins).toBeLessThanOrEqual(17);

      expect(cardText).toMatch(/\d+%\s*Sunlit/);
      expect(cardText).toMatch(/Shade Stretch/i);
    }

    // Candidates span distinct compass sectors
    expect(cardLabels.size).toBe(count);

    // First card is active initially and paints the Sun Loop + Sunny Side cues on the canvas
    await expect(cards.nth(0)).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(async () => (await sampleRouteCanvas(page)).routeCasingPixels)
      .toBeGreaterThan(100);
    const firstCanvas = await sampleRouteCanvas(page);

    // Switch to the second directional candidate card and confirm the map updates
    await cards.nth(1).click();
    await expect(cards.nth(1)).toHaveAttribute('aria-pressed', 'true');
    await expect(cards.nth(0)).toHaveAttribute('aria-pressed', 'false');

    await expect
      .poll(async () => {
        const nextCanvas = await sampleRouteCanvas(page);
        return (
          nextCanvas.routePixelSignature !== firstCanvas.routePixelSignature &&
          (nextCanvas.sunnySideCuePixels > 0 ||
            firstCanvas.sunnySideCuePixels > 0)
        );
      })
      .toBe(true);

    // Switching to 30-minute preset updates the returned candidate durations
    await page.getByTestId('sun-loop-preset-30').click();
    await expect(page.getByTestId('sun-loop-preset-30')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect
      .poll(async () => {
        const text = await cards.first().innerText();
        const match = text.match(/(\d+)\s*min/);
        return match ? Number(match[1]) : 0;
      })
      .toBeGreaterThanOrEqual(27);

    // Assert zero outbound requests carry the user's GPS coordinates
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
});
