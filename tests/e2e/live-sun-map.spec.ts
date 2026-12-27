import { expect, test } from '@playwright/test';

const USER_LAT = 38.713912;
const USER_LON = -9.139427;

// Lisbon equinox midday (~12:30 UTC, solar elevation ~51 deg, azimuth ~180 deg)
const LISBON_MIDDAY_ISO = '2025-03-20T12:30:00Z';
// Lisbon equinox low sun below 3 deg (~18:30 UTC, solar elevation ~1 deg)
const LISBON_BELOW_CUTOFF_ISO = '2025-03-20T18:30:00Z';

async function sampleMapCanvasColors(page: import('@playwright/test').Page) {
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
      if (r >= 50 && r <= 105 && g >= 65 && g <= 120 && b >= 85 && b <= 140 && b > r + 10) {
        slatePixels++;
      }
    }

    return {
      width: canvas.width,
      height: canvas.height,
      amberPixels,
      slatePixels,
    };
  });
}

async function expectLisbonStreetSegmentsRendered(
  page: import('@playwright/test').Page,
) {
  await expect
    .poll(async () => {
      const sample = await sampleMapCanvasColors(page);
      return sample.amberPixels > 50 && sample.slatePixels > 50;
    })
    .toBe(true);
}

async function expectTapUpdatesActiveStreetSegment(
  page: import('@playwright/test').Page,
) {
  await page.getByRole('button', { name: /field debug/i }).click();
  const initialLabel = await page.getByTestId('active-segment-id').innerText();

  const canvas = page.locator('canvas.maplibregl-canvas');
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();

  // Tap a distant street near the upper-left quadrant so the active Street Segment changes
  await page.mouse.click(
    box!.x + box!.width * 0.2,
    box!.y + box!.height * 0.35,
  );
  await expect(page.getByTestId('active-segment-id')).not.toHaveText(
    initialLabel,
  );
}

test.describe('PWA UI seam', () => {
  test('renders amber Sunlit and slate Shade Street Segments with required attribution and zero GPS leaks', async ({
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

    // Wait for the Worker-computed Street Segments to paint on the 2D map
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId('location-fallback-notice')).toHaveCount(0);

    const footer = page.locator('footer');
    await expect(footer).toContainText('Direção-Geral do Território (CC BY 4.0)');
    await expect(footer).toContainText('© OpenStreetMap contributors');

    // Verify both amber (Sunlit) and slate (Shade) Street Segments are rendered on the canvas
    await expect
      .poll(async () => {
        const sample = await sampleMapCanvasColors(page);
        return sample.amberPixels > 50 && sample.slatePixels > 50;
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

  test('renders all Street Segments in slate Shade when solar elevation is below 3 degrees', async ({
    page,
  }) => {
    await page.clock.install({ time: new Date(LISBON_BELOW_CUTOFF_ISO) });

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    await expect
      .poll(async () => {
        const sample = await sampleMapCanvasColors(page);
        return sample.amberPixels === 0 && sample.slatePixels > 100;
      })
      .toBe(true);
  });

  test('centres on central Lisbon with a dismissible notice when GPS is outside Lisbon and leaks zero coordinates', async ({
    context,
    page,
  }) => {
    const OUTSIDE_LAT = 51.507412;
    const OUTSIDE_LON = -0.127845;

    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({
      latitude: OUTSIDE_LAT,
      longitude: OUTSIDE_LON,
    });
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

    const notice = page.getByTestId('location-fallback-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(/outside Lisbon/i);

    // Map remains centred on central Lisbon with both Sunlit and Shade Street Segments visible
    await expectLisbonStreetSegmentsRendered(page);

    // Dismiss the notice and confirm it disappears while map stays interactive
    await notice.getByRole('button', { name: /dismiss/i }).click();
    await expect(notice).toBeHidden();

    // Tap a distant street after dismissal to confirm interactive Street Segment selection works
    await expectTapUpdatesActiveStreetSegment(page);

    // Verify zero outbound requests carry the visitor's out-of-Lisbon GPS coordinates
    const forbiddenSubstrings = [
      String(OUTSIDE_LAT),
      String(OUTSIDE_LON),
      OUTSIDE_LAT.toFixed(4),
      OUTSIDE_LON.toFixed(4),
      OUTSIDE_LAT.toFixed(3),
      OUTSIDE_LON.toFixed(3),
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

  test('centres on central Lisbon with a dismissible notice when GPS permission is denied', async ({
    context,
    page,
  }) => {
    await context.clearPermissions();
    await page.clock.install({ time: new Date(LISBON_MIDDAY_ISO) });

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    const notice = page.getByTestId('location-fallback-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(/location permission denied/i);

    // Map remains centred on central Lisbon with both Sunlit and Shade Street Segments visible
    await expectLisbonStreetSegmentsRendered(page);

    await notice.getByRole('button', { name: /dismiss/i }).click();
    await expect(notice).toBeHidden();

    // Tap a distant street after dismissal to confirm interactive Street Segment selection works
    await expectTapUpdatesActiveStreetSegment(page);
  });

  test('copies the active Street Segment ID, timestamp, and observed sun/shade note to the clipboard via field debug', async ({
    context,
    page,
  }) => {
    await context.grantPermissions([
      'geolocation',
      'clipboard-read',
      'clipboard-write',
    ]);
    await context.setGeolocation({ latitude: USER_LAT, longitude: USER_LON });
    await page.clock.install({ time: new Date(LISBON_MIDDAY_ISO) });

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    // Tap the map canvas to activate a Street Segment
    const canvas = page.locator('canvas.maplibregl-canvas');
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width * 0.55, box!.y + box!.height * 0.55);

    // Open the subtle field debug panel
    await page.getByRole('button', { name: /field debug/i }).click();
    const debugPanel = page.getByTestId('field-debug-panel');
    await expect(debugPanel).toBeVisible();

    const activeSegmentLabel = await debugPanel
      .getByTestId('active-segment-id')
      .innerText();
    const segmentMatch = activeSegmentLabel.match(/\d+/);
    expect(segmentMatch).not.toBeNull();
    const activeSegmentId = segmentMatch![0];

    // Record an observed sun/shade mismatch note and copy to clipboard
    await debugPanel.getByRole('radio', { name: /shade/i }).check();
    await debugPanel
      .getByLabel(/observed note/i)
      .fill('West sidewalk shaded by scaffolding');
    await debugPanel.getByRole('button', { name: /copy debug log/i }).click();

    await expect(debugPanel).toContainText(/copied/i);

    const clipboardText = await page.evaluate(() =>
      navigator.clipboard.readText(),
    );
    expect(clipboardText).toContain(`Street Segment: ${activeSegmentId}`);
    expect(clipboardText).toMatch(
      /Timestamp: 2025-03-20T12:30:\d{2}\.\d{3}Z/,
    );
    expect(clipboardText).toContain(
      'Observed: Shade — West sidewalk shaded by scaffolding',
    );
    // Clipboard export must never leak raw user GPS coordinates
    expect(clipboardText).not.toContain(USER_LAT.toFixed(3));
    expect(clipboardText).not.toContain(USER_LON.toFixed(3));
  });

  test('loads versioned pack via manifest and falls back to GeoJSON when PMTiles basemap is absent', async ({
    page,
  }) => {
    await page.clock.install({ time: new Date(LISBON_MIDDAY_ISO) });

    await page.route('**/city-pack-manifest.json', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          schemaVersion: 1,
          city: 'lisbon',
          municipality: 'Concelho de Lisboa',
          version: '2025.03',
          attribution: {
            lidar: 'Direção-Geral do Território (CC BY 4.0)',
            osm: '© OpenStreetMap contributors',
          },
          pack: {
            url: '/fixtures/lisbon-baixa.swpk',
          },
          basemap: {
            pmtilesUrl: '/assets/basemaps/lisbon-muted-missing.pmtiles',
            fallbackBuildingsUrl: '/fixtures/lisbon-baixa-buildings.geojson',
          },
        }),
      });
    });

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    await expectLisbonStreetSegmentsRendered(page);
    const footer = page.locator('footer');
    await expect(footer).toContainText('Direção-Geral do Território (CC BY 4.0)');
    await expect(footer).toContainText('© OpenStreetMap contributors');
  });
});
