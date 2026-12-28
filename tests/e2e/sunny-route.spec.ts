import { expect, test } from '@playwright/test';

// NW corner of Lisbon Baixa fixture grid (in Shade at midday)
const USER_LAT = 38.713214;
const USER_LON = -9.138719;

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
        routePixelSignature = (routePixelSignature + ((i >> 2) % 997)) % 1_000_000_007;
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

test.describe('PWA UI seam — Sunny Route planning', () => {
  test('plans 2-3 Sunny Route candidates from live GPS origin on map tap, shows card metrics, switches active route and Sunny Side cues on the canvas, and leaks zero GPS', async ({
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

    // Origin defaults to Live GPS
    await expect(page.getByTestId('origin-mode-button')).toContainText(
      'Live GPS',
    );

    // Pan east from the NW live-GPS origin so the east edge of Baixa is visible on the 390px viewport
    const canvas = page.locator('canvas.maplibregl-canvas');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Map canvas bounding box unavailable');

    await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.6);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.48, {
      steps: 8,
    });
    await page.mouse.up();

    // Tap (r=1, c=2) where Balanced (4 hops) and Max Sun (6 hops) diverge with distinct Sunny Side cues
    await page.mouse.click(box.x + box.width * 0.77, box.y + box.height * 0.71);

    // Expect 2-3 deduplicated candidate cards
    const cards = page.getByTestId('route-candidate-card');
    await expect(cards.first()).toBeVisible({ timeout: 10_000 });
    const count = await cards.count();
    expect(count).toBeGreaterThanOrEqual(2);
    expect(count).toBeLessThanOrEqual(3);

    // Each card shows duration, percentage Sunlit, and longest Shade Stretch
    for (let i = 0; i < count; i++) {
      const cardText = await cards.nth(i).innerText();
      expect(cardText).toMatch(/\d+\s*min/);
      expect(cardText).toMatch(/\d+%\s*Sunlit/);
      expect(cardText).toMatch(/Shade Stretch/i);
    }

    // First card is selected initially and paints an active route line on the map canvas
    await expect(cards.nth(0)).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(async () => (await sampleRouteCanvas(page)).routeCasingPixels)
      .toBeGreaterThan(100);
    const firstCanvas = await sampleRouteCanvas(page);

    // Tapping the last card switches the active route line and Sunny Side cues on the canvas
    const lastIdx = count - 1;
    await cards.nth(lastIdx).click();
    await expect(cards.nth(lastIdx)).toHaveAttribute('aria-pressed', 'true');
    await expect(cards.nth(0)).toHaveAttribute('aria-pressed', 'false');

    await expect
      .poll(async () => {
        const nextCanvas = await sampleRouteCanvas(page);
        return (
          nextCanvas.routePixelSignature !== firstCanvas.routePixelSignature &&
          (nextCanvas.sunnySideCuePixels > 0 ||
            firstCanvas.sunnySideCuePixels > 0) &&
          nextCanvas.sunnySideCuePixels !== firstCanvas.sunnySideCuePixels
        );
      })
      .toBe(true);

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

  test('allows overriding the origin by tapping the map and replanning a Sunny Route', async ({
    page,
  }) => {
    await page.clock.install({ time: new Date(LISBON_MIDDAY_ISO) });
    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    const canvas = page.locator('canvas.maplibregl-canvas');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Map canvas bounding box unavailable');

    // Explicitly switch to Pick Origin mode and tap upper-left (NW) of the map
    await page.getByTestId('origin-mode-button').click();
    await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.25);

    await expect(page.getByTestId('origin-mode-button')).toContainText(
      'Map pin',
    );

    // Next tap picks the destination (SE) and generates candidate cards
    await page.mouse.click(box.x + box.width * 0.78, box.y + box.height * 0.72);

    const cards = page.getByTestId('route-candidate-card');
    await expect(cards.first()).toBeVisible({ timeout: 10_000 });
    const count = await cards.count();
    expect(count).toBeGreaterThanOrEqual(2);
    expect(count).toBeLessThanOrEqual(3);
  });

  test('toggling Avoid stairs & steep climbs updates planned candidates without making step-free promises', async ({
    context,
    page,
  }) => {
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ latitude: USER_LAT, longitude: USER_LON });
    await page.clock.install({ time: new Date(LISBON_MIDDAY_ISO) });

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId('origin-mode-button')).toContainText(
      'Live GPS',
    );

    const toggle = page.getByRole('switch', {
      name: /avoid stairs & steep climbs/i,
    });
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');

    // Pan east so the eastern hillside streets of Baixa are visible, then tap destination
    const canvas = page.locator('canvas.maplibregl-canvas');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Map canvas bounding box unavailable');

    await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.6);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.48, {
      steps: 8,
    });
    await page.mouse.up();

    await page.mouse.click(box.x + box.width * 0.77, box.y + box.height * 0.71);

    const cards = page.getByTestId('route-candidate-card');
    await expect(cards.first()).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(async () => (await sampleRouteCanvas(page)).routeCasingPixels)
      .toBeGreaterThan(100);
    const candidatesTray = page.getByLabel('Sunny Route candidates');
    const beforeToggleText = await candidatesTray.innerText();

    // Enable Avoid stairs & steep climbs
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('avoid-stairs-note')).toBeVisible();

    // Planned candidates update and keep an active route rendered on the map canvas
    await expect(candidatesTray).not.toHaveText(beforeToggleText);
    await expect
      .poll(async () => (await sampleRouteCanvas(page)).routeCasingPixels)
      .toBeGreaterThan(100);

    // Keep copy honest: never claim step-free or wheelchair-accessible routing
    const pageText = await page.locator('body').innerText();
    expect(pageText).not.toMatch(/step[- ]free|wheelchair/i);
  });
});
