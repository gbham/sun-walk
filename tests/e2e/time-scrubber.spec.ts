import { expect, test, type Page } from '@playwright/test';

const USER_LAT = 38.711712;
const USER_LON = -9.137489;

// Lisbon equinox 2025-03-20 (Europe/Lisbon is UTC+0):
// 3-degree sunrise is ~07:00 UTC, 3-degree sunset is ~18:29 UTC
const LISBON_PRE_DAWN_ISO = '2025-03-20T05:00:00Z';
const LISBON_MIDDAY_ISO = '2025-03-20T12:30:00Z';
const LISBON_PRE_SUNSET_ISO = '2025-03-20T18:10:00Z';
const LISBON_POST_SUNSET_ISO = '2025-03-20T19:30:00Z';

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

test.describe('PWA UI seam — Later-today time scrubber and daylight boundaries', () => {
  test('defaults to Leave now during daylight, displays neighbourhood sun along the bar, and repaints Street Segments live while scrubbing', async ({
    context,
    page,
  }) => {
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ latitude: USER_LAT, longitude: USER_LON });
    await page.clock.install({ time: new Date(LISBON_MIDDAY_ISO) });

    const recordedRequests: string[] = [];
    page.on('request', (req) => {
      recordedRequests.push(
        [req.url(), JSON.stringify(req.headers()), req.postData() ?? ''].join(
          ' ',
        ),
      );
    });

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    const leaveNowBtn = page.getByTestId('leave-now-button');
    await expect(leaveNowBtn).toBeEnabled();
    await expect(leaveNowBtn).toHaveAttribute('aria-pressed', 'true');

    // Neighbourhood sun bar is rendered along the scrubber
    const sunBar = page.getByTestId('neighbourhood-sun-bar');
    await expect(sunBar).toBeVisible();
    expect(await sunBar.locator('[data-testid="sun-bar-slot"]').count()).toBeGreaterThanOrEqual(8);

    // Midday map renders amber Sunlit segments
    await expect
      .poll(async () => (await sampleMapCanvasColors(page)).amberPixels)
      .toBeGreaterThan(50);
    const middayAmber = (await sampleMapCanvasColors(page)).amberPixels;

    // Scrub to the end of today's daylight bar (3-degree sunset cutoff)
    const scrubber = page.getByTestId('time-scrubber-input');
    const maxTimestamp = Number(await scrubber.getAttribute('max'));
    expect(maxTimestamp).toBeGreaterThan(Date.parse(LISBON_MIDDAY_ISO));

    await setScrubberValue(page, maxTimestamp);
    await expect(leaveNowBtn).toHaveAttribute('aria-pressed', 'false');

    // Map repaints smoothly in real time to all slate Shade at the 3-degree cutoff
    await expect
      .poll(async () => {
        const sample = await sampleMapCanvasColors(page);
        return sample.amberPixels === 0 && sample.slatePixels > 100;
      })
      .toBe(true);

    // Clicking Leave now returns to live midday sunlight
    await leaveNowBtn.click();
    await expect(leaveNowBtn).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(async () => (await sampleMapCanvasColors(page)).amberPixels)
      .toBeGreaterThan(Math.min(50, middayAmber - 1));

    // Zero outbound GPS leaks
    for (const payload of recordedRequests) {
      expect(payload).not.toContain(USER_LAT.toFixed(3));
      expect(payload).not.toContain(USER_LON.toFixed(3));
    }
  });

  test('warns when a Sun Loop crosses the 3-degree sunset and offers an Until sunset chip that caps duration before dusk', async ({
    context,
    page,
  }) => {
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ latitude: USER_LAT, longitude: USER_LON });
    await page.clock.install({ time: new Date(LISBON_PRE_SUNSET_ISO) });

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    // Request a 30-minute Sun Loop ~20 minutes before 3-degree sunset
    await page.getByTestId('sun-loop-preset-30').click();
    const cards = page.getByTestId('route-candidate-card');
    await expect(cards.first()).toBeVisible({ timeout: 10_000 });

    // Candidate card warns that the sun sets mid-walk
    await expect(
      cards.first().getByTestId('sunset-crossing-warning'),
    ).toBeVisible();
    await expect(
      cards.first().getByTestId('sunset-crossing-warning'),
    ).toContainText(/sun sets/i);

    // "Until sunset" chip is offered for Sun Loops
    const untilSunsetChip = page.getByTestId('until-sunset-chip');
    await expect(untilSunsetChip).toBeVisible();
    await untilSunsetChip.click();
    await expect(untilSunsetChip).toHaveAttribute('aria-pressed', 'true');

    // Replanned Sun Loop finishes before dusk with no sunset-crossing warning
    await expect(cards.first()).toBeVisible({ timeout: 10_000 });
    await expect(
      cards.first().getByTestId('sunset-crossing-warning'),
    ).toHaveCount(0);

    const cardText = await cards.first().innerText();
    const durationMatch = cardText.match(/(\d+)\s*min/);
    expect(durationMatch).not.toBeNull();
    expect(Number(durationMatch![1])).toBeLessThanOrEqual(21);

    // Verify HUD, candidates tray, scrubber, debug button, and footer do not overlap on 390x844
    const boxes = await Promise.all([
      page.locator('.sun-map-top-stack').boundingBox(),
      page.locator('.route-candidates-tray').boundingBox(),
      page.getByTestId('time-scrubber-bar').boundingBox(),
      page.locator('footer').boundingBox(),
    ]);
    for (const box of boxes) {
      expect(box).not.toBeNull();
    }
    const [topStack, tray, scrubberBar, footer] = boxes as NonNullable<
      (typeof boxes)[number]
    >[];
    expect(topStack.y + topStack.height).toBeLessThanOrEqual(tray.y + 1);
    expect(tray.y + tray.height).toBeLessThanOrEqual(scrubberBar.y + 1);
    expect(scrubberBar.y + scrubberBar.height).toBeLessThanOrEqual(
      footer.y + 1,
    );
  });

  test('snaps the time scrubber to the first Sunlit hour today when opened before sunrise', async ({
    page,
  }) => {
    await page.clock.install({ time: new Date(LISBON_PRE_DAWN_ISO) });

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    // Scrubber snapped past 05:00 to the first Sunlit hour today
    const scrubber = page.getByTestId('time-scrubber-input');
    const snappedMs = Number(await scrubber.inputValue());
    expect(snappedMs).toBeGreaterThan(Date.parse('2025-03-20T06:30:00Z'));
    expect(snappedMs).toBeLessThan(Date.parse('2025-03-20T12:00:00Z'));
    await expect(page.getByTestId('scrubber-time-label')).toContainText(
      /first sunlit hour/i,
    );

    // Map evaluates the snapped first Sunlit hour with Sunlit Street Segments
    const legendText = await page.locator('.sun-map-legend').innerText();
    const sunlitMatch = legendText.match(/Sunlit\s*\((\d+)\)/);
    expect(sunlitMatch).not.toBeNull();
    expect(Number(sunlitMatch![1])).toBeGreaterThan(0);
  });

  test('disables Leave now with a clear notice after sunset while keeping today daylight bar scrubbable in preview mode', async ({
    page,
  }) => {
    await page.clock.install({ time: new Date(LISBON_POST_SUNSET_ISO) });

    await page.goto('/');
    await expect(page.getByTestId('sun-map-ready')).toBeVisible({
      timeout: 15_000,
    });

    const leaveNowBtn = page.getByTestId('leave-now-button');
    await expect(leaveNowBtn).toBeDisabled();

    const notice = page.getByTestId('post-sunset-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(/preview/i);

    // Initially renders all slate Shade after sunset
    await expect
      .poll(async () => {
        const sample = await sampleMapCanvasColors(page);
        return sample.amberPixels === 0 && sample.slatePixels > 100;
      })
      .toBe(true);

    // Today's daylight bar remains enabled and scrubbable in preview mode
    const scrubber = page.getByTestId('time-scrubber-input');
    await expect(scrubber).toBeEnabled();
    const minMs = Number(await scrubber.getAttribute('min'));
    const maxMs = Number(await scrubber.getAttribute('max'));
    const middayMs = Math.round((minMs + maxMs) / 2);

    await setScrubberValue(page, middayMs);

    // Scrubbing into today's daylight repaints amber Sunlit Street Segments
    await expect
      .poll(async () => (await sampleMapCanvasColors(page)).amberPixels)
      .toBeGreaterThan(50);
  });
});
