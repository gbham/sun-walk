import { expect, test, type Page } from '@playwright/test';

const LISBON_MIDDAY_ISO = '2025-03-20T12:30:00Z';

async function stubMiddayAndOpenMeteo(page: Page) {
  await page.clock.install({ time: new Date(LISBON_MIDDAY_ISO) });
  await page.route('https://api.open-meteo.com/v1/forecast**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        latitude: 38.72,
        longitude: -9.14,
        hourly: {
          time: ['2025-03-20T12:00'],
          direct_radiation_instant: [560],
        },
      }),
    }),
  );
}

function trackPageErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));
  return { consoleErrors, pageErrors };
}

test.describe('PWA metadata, loading state, and responsive layout', () => {
  test('exposes installable manifest, real PNG/SVG icons, and social meta tags with zero console errors', async ({
    page,
    request,
  }) => {
    const { consoleErrors, pageErrors } = trackPageErrors(page);
    await stubMiddayAndOpenMeteo(page);

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId('pack-loading-pill')).toHaveCount(0);

    // Verify head links and PWA/social meta tags
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
      'href',
      '/manifest.webmanifest',
    );
    await expect(
      page.locator('link[rel="icon"][type="image/svg+xml"]'),
    ).toHaveAttribute('href', '/favicon.svg');
    await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute(
      'href',
      '/icons/apple-touch-icon.png',
    );
    await expect(
      page.locator('meta[name="apple-mobile-web-app-capable"]'),
    ).toHaveAttribute('content', 'yes');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
      'content',
      '#f2f0ec',
    );
    await expect(page.locator('meta[property="og:title"]')).toHaveAttribute(
      'content',
      'Sun Walk',
    );
    await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute(
      'content',
      'summary',
    );

    // Fetch and validate manifest.webmanifest
    const manifestResp = await request.get('/manifest.webmanifest');
    expect(manifestResp.status()).toBe(200);
    const manifest = await manifestResp.json();
    expect(manifest.id).toBe('/');
    expect(manifest.orientation).toBeTruthy();
    expect(Array.isArray(manifest.categories)).toBe(true);
    expect(manifest.categories.length).toBeGreaterThan(0);

    const icons: Array<{ src: string; sizes: string; purpose?: string }> =
      manifest.icons;
    expect(icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          src: '/icons/icon-192.png',
          sizes: '192x192',
        }),
        expect.objectContaining({
          src: '/icons/icon-512.png',
          sizes: '512x512',
        }),
        expect.objectContaining({
          src: '/icons/icon-maskable-512.png',
          sizes: '512x512',
          purpose: 'maskable',
        }),
      ]),
    );

    // Every PNG icon resolves with 200 and valid PNG signature bytes
    const pngPaths = [
      ...icons.map((i) => i.src),
      '/icons/apple-touch-icon.png',
    ];
    for (const pngPath of pngPaths) {
      const resp = await request.get(pngPath);
      expect(resp.status()).toBe(200);
      const body = await resp.body();
      expect(
        body
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
      ).toBe(true);
    }

    const svgResp = await request.get('/favicon.svg');
    expect(svgResp.status()).toBe(200);
    expect(await svgResp.text()).toContain('<svg');

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('shows loading pill while City Pack fetches and recovers via Retry after a load error', async ({
    page,
  }) => {
    await stubMiddayAndOpenMeteo(page);

    let packAttempts = 0;
    let releaseFirstFailure: (() => void) | null = null;
    const firstPackBlocked = new Promise<void>((resolve) => {
      releaseFirstFailure = resolve;
    });

    await page.route('**/*.swpk', async (route) => {
      packAttempts++;
      if (packAttempts === 1) {
        await firstPackBlocked;
        await route.fulfill({ status: 500, body: 'Pack unavailable' });
        return;
      }
      await route.continue();
    });

    await page.goto('/');

    // Loading pill appears while the City Pack request is in flight
    await expect(page.getByTestId('pack-loading-pill')).toBeVisible();
    await expect(page.getByTestId('pack-loading-pill')).toContainText(
      /loading city pack/i,
    );

    // Let the first pack fetch fail so the Retry button appears
    releaseFirstFailure!();
    const retryBtn = page.getByTestId('pack-retry-button');
    await expect(retryBtn).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('pack-loading-pill')).toHaveCount(0);

    // Clicking Retry recovers cleanly and dismisses the loading state
    await retryBtn.click();
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId('pack-loading-pill')).toHaveCount(0);
    await expect(page.getByTestId('pack-retry-button')).toHaveCount(0);
  });

  test('maintains non-overlapping, centered floating controls on desktop (1280x800) and compact non-overlapping layout on mobile (390x844)', async ({
    page,
  }) => {
    const { consoleErrors, pageErrors } = trackPageErrors(page);
    await stubMiddayAndOpenMeteo(page);

    // Desktop layout check
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    // Trigger candidate cards so the bottom stack is at full height
    await page.getByTestId('sun-loop-preset-15').click();
    await expect(page.getByTestId('route-candidate-card').first()).toBeVisible({
      timeout: 10_000,
    });

    const desktopTopBox = await page
      .locator('.sun-map-top-stack')
      .boundingBox();
    const desktopBottomBox = await page
      .locator('.sun-map-bottom-stack')
      .boundingBox();
    expect(desktopTopBox).not.toBeNull();
    expect(desktopBottomBox).not.toBeNull();

    // Constrained centered column on desktop (not stretched across 1280px)
    expect(desktopTopBox!.width).toBeLessThanOrEqual(565);
    expect(desktopBottomBox!.width).toBeLessThanOrEqual(565);
    const desktopTopCenter = desktopTopBox!.x + desktopTopBox!.width / 2;
    expect(Math.abs(desktopTopCenter - 640)).toBeLessThan(12);
    // Zero vertical overlap between top HUD and bottom controls
    expect(desktopTopBox!.y + desktopTopBox!.height).toBeLessThan(
      desktopBottomBox!.y,
    );

    // Mobile layout check
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileTopBox = await page.locator('.sun-map-top-stack').boundingBox();
    const mobileBottomBox = await page
      .locator('.sun-map-bottom-stack')
      .boundingBox();
    expect(mobileTopBox).not.toBeNull();
    expect(mobileBottomBox).not.toBeNull();

    expect(mobileTopBox!.x).toBeGreaterThanOrEqual(0);
    expect(mobileTopBox!.x + mobileTopBox!.width).toBeLessThanOrEqual(390);
    expect(mobileBottomBox!.x).toBeGreaterThanOrEqual(0);
    expect(mobileBottomBox!.x + mobileBottomBox!.width).toBeLessThanOrEqual(
      390,
    );
    expect(mobileTopBox!.y + mobileTopBox!.height).toBeLessThan(
      mobileBottomBox!.y,
    );

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
