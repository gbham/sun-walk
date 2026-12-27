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
});
