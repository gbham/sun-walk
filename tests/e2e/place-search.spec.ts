import { expect, test } from '@playwright/test';

// NW corner of Lisbon Baixa fixture grid
const USER_LAT = 38.713214;
const USER_LON = -9.138719;

// Lisbon equinox midday (~12:30 UTC, solar elevation ~51 deg, azimuth ~180 deg)
const LISBON_MIDDAY_ISO = '2025-03-20T12:30:00Z';

async function expectNoPermanentMapPoiPins(
  page: import('@playwright/test').Page,
  checkCanvasForUnrequestedPins = false,
) {
  await expect(page.locator('.maplibregl-marker')).toHaveCount(0);
  await expect(page.locator('[data-testid*="poi-pin"]')).toHaveCount(0);

  if (checkCanvasForUnrequestedPins) {
    // Before any destination is selected, no red destination/POI pin pixels (#dc2626) should appear on the canvas
    const redPinPixels = await page.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>(
        'canvas.maplibregl-canvas',
      );
      if (!canvas) throw new Error('MapLibre canvas not found');
      const offscreen = document.createElement('canvas');
      offscreen.width = canvas.width;
      offscreen.height = canvas.height;
      const ctx = offscreen.getContext('2d');
      if (!ctx) throw new Error('Could not create 2D context');
      ctx.drawImage(canvas, 0, 0);
      const { data } = ctx.getImageData(
        0,
        0,
        offscreen.width,
        offscreen.height,
      );
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 200) continue;
        if (data[i] > 195 && data[i + 1] < 70 && data[i + 2] < 70) {
          count++;
        }
      }
      return count;
    });
    expect(redPinPixels).toBe(0);
  }
}

test.describe('PWA UI seam — Local in-pack place search and nearby Sunlit suggestions', () => {
  test('overrides origin by searching the in-pack gazetteer, picks a destination by search, plans a Sunny Route, shows zero permanent POI pins, and makes zero network requests during search', async ({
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

    await expectNoPermanentMapPoiPins(page, true);

    // Record every network request fired after the map is ready
    const searchPhaseRequests: string[] = [];
    page.on('request', (req) => {
      searchPhaseRequests.push(req.url());
    });

    // Override origin by searching for a transit stop in the bundled City Pack
    await page.getByTestId('open-origin-search').click();
    const sheet = page.getByTestId('place-search-sheet');
    await expect(sheet).toBeVisible();

    const input = page.getByTestId('place-search-input');
    await input.fill('baixa');

    const results = page.getByTestId('place-search-result');
    await expect(results).toHaveCount(1);
    await expect(results.first()).toContainText('Baixa-Chiado');
    await results.first().click();

    await expect(sheet).toBeHidden();
    await expect(page.getByTestId('origin-mode-button')).toContainText(
      'Baixa-Chiado',
    );

    // Pick destination by searching diacritic-insensitively for a square
    await page.getByTestId('open-destination-search').click();
    await expect(sheet).toBeVisible();
    await input.fill('praca');

    await expect(results).toHaveCount(1);
    await expect(results.first()).toContainText('Praça do Comércio');
    await results.first().click();

    await expect(sheet).toBeHidden();
    await expect(page.getByTestId('destination-mode-button')).toContainText(
      'Praça do Comércio',
    );

    // Sunny Route candidates are planned locally
    const cards = page.getByTestId('route-candidate-card');
    await expect(cards.first()).toBeVisible({ timeout: 10_000 });

    await expectNoPermanentMapPoiPins(page);
    expect(searchPhaseRequests).toEqual([]);
  });

  test('suggests nearby Sunlit miradouros and squares on an empty destination search sheet without placing permanent POI pins or making network requests', async ({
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

    const searchPhaseRequests: string[] = [];
    page.on('request', (req) => {
      searchPhaseRequests.push(req.url());
    });

    // Open destination search with an empty query
    await page.getByTestId('open-destination-search').click();
    const sheet = page.getByTestId('place-search-sheet');
    await expect(sheet).toBeVisible();

    const suggestions = page.getByTestId('sunlit-suggestion-item');
    await expect(suggestions).toHaveCount(2);

    const suggestionTexts = await suggestions.allInnerTexts();
    const joined = suggestionTexts.join(' | ');
    expect(joined).toContain('Miradouro de Santa Luzia');
    expect(joined).toContain('Praça do Comércio');
    // Shaded square and non-miradouro/square places must not be suggested
    expect(joined).not.toContain('Largo de São Domingos');
    expect(joined).not.toContain('Rua Augusta');
    expect(joined).not.toContain('Baixa-Chiado');
    expect(joined).not.toContain('Elevador de Santa Justa');

    // Pick a Sunlit suggestion to plan a Sunny Route
    await suggestions.first().click();
    await expect(sheet).toBeHidden();

    const cards = page.getByTestId('route-candidate-card');
    await expect(cards.first()).toBeVisible({ timeout: 10_000 });

    await expectNoPermanentMapPoiPins(page);
    expect(searchPhaseRequests).toEqual([]);
  });
});
