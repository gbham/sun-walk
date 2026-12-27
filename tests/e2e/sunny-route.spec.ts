import { expect, test } from '@playwright/test';

// NW corner of Lisbon Baixa fixture grid (in Shade at midday)
const USER_LAT = 38.713214;
const USER_LON = -9.138719;

// Lisbon equinox midday (~12:30 UTC, solar elevation ~51 deg, azimuth ~180 deg)
const LISBON_MIDDAY_ISO = '2025-03-20T12:30:00Z';

test.describe('PWA UI seam — Sunny Route planning', () => {
  test('plans 2-3 Sunny Route candidates from live GPS origin on map tap, shows card metrics, switches active route and Sunny Side cues, and leaks zero GPS', async ({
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

    // Origin should default to Live GPS
    await expect(page.getByTestId('origin-mode-button')).toContainText(
      'Live GPS',
    );

    // Tap bottom-right of the map canvas to pick a destination in the SE corner of Baixa
    const canvas = page.locator('canvas.maplibregl-canvas');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Map canvas bounding box unavailable');

    await page.mouse.click(box.x + box.width * 0.78, box.y + box.height * 0.62);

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

    // First card is selected initially
    await expect(cards.nth(0)).toHaveAttribute('aria-pressed', 'true');
    const activeRouteMeta = page.getByTestId('active-route-map-state');
    const firstSegments = await activeRouteMeta.getAttribute(
      'data-route-segments',
    );
    expect(firstSegments).toBeTruthy();

    // Tapping the last card switches the active route line and Sunny Side cues
    const lastIdx = count - 1;
    await cards.nth(lastIdx).click();
    await expect(cards.nth(lastIdx)).toHaveAttribute('aria-pressed', 'true');
    await expect(cards.nth(0)).toHaveAttribute('aria-pressed', 'false');

    const secondSegments = await activeRouteMeta.getAttribute(
      'data-route-segments',
    );
    expect(secondSegments).toBeTruthy();
    expect(secondSegments).not.toBe(firstSegments);

    // Verify Sunny Side cues attribute is present on the map state
    const sunnySideCues = await activeRouteMeta.getAttribute(
      'data-sunny-side-cues',
    );
    expect(sunnySideCues).not.toBeNull();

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
});
