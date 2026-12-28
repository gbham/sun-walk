import { expect, test, type Page } from '@playwright/test';

// NW corner of Lisbon Baixa fixture grid
const ROUTE_START_LAT = 38.713214;
const ROUTE_START_LON = -9.138719;

// Mid-walk off-route position (~120m south of NW start, still far from SE destination)
const ROUTE_MIDWALK_LAT = 38.712151;
const ROUTE_MIDWALK_LON = -9.138719;

// Central Lisbon Baixa core (start for Sun Loop)
const BAIXA_CENTER_LAT = 38.711712;
const BAIXA_CENTER_LON = -9.137489;

// ~200m east of Baixa center (mid-walk position for Sun Loop)
const LOOP_MIDWALK_LAT = 38.711712;
const LOOP_MIDWALK_LON = -9.135201;

// Lisbon equinox midday (~12:30 UTC)
const LISBON_MIDDAY_ISO = '2025-03-20T12:30:00Z';

async function installNoPromptSpies(page: Page) {
  await page.addInitScript(() => {
    const counts = { speechSpeak: 0, vibrate: 0 };
    (window as unknown as { __sunWalkPromptCounts: typeof counts }).__sunWalkPromptCounts = counts;

    if ('speechSynthesis' in window && window.speechSynthesis) {
      window.speechSynthesis.speak = () => {
        counts.speechSpeak++;
      };
    }

    if ('vibrate' in navigator) {
      navigator.vibrate = () => {
        counts.vibrate++;
        return true;
      };
    }
  });
}

async function getPromptCounts(page: Page) {
  return page.evaluate(
    () =>
      (
        window as unknown as {
          __sunWalkPromptCounts: { speechSpeak: number; vibrate: number };
        }
      ).__sunWalkPromptCounts,
  );
}

async function sampleActiveWalkCanvas(page: Page) {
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
    let liveGpsDotPixels = 0;
    let liveGpsSumX = 0;
    let liveGpsSumY = 0;

    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];
      if (a < 200) continue;

      const pixelIdx = i >> 2;

      // Dark navy route casing (#0f172a)
      if (r < 35 && g < 45 && b < 70) {
        routeCasingPixels++;
        routePixelSignature =
          (routePixelSignature + (pixelIdx % 997)) % 1_000_000_007;
      }

      // Pale yellow Sunny Side cue (#fef08a)
      if (r > 235 && g > 220 && b > 100 && b < 175) {
        sunnySideCuePixels++;
      }

      // Vivid royal-blue live GPS dot (#2563eb: rgb(37, 99, 235))
      if (r < 75 && g > 70 && g < 135 && b > 205) {
        liveGpsDotPixels++;
        liveGpsSumX += pixelIdx % offscreen.width;
        liveGpsSumY += Math.floor(pixelIdx / offscreen.width);
      }
    }

    return {
      routeCasingPixels,
      sunnySideCuePixels,
      routePixelSignature,
      liveGpsDotPixels,
      liveGpsCentroidX:
        liveGpsDotPixels > 0 ? liveGpsSumX / liveGpsDotPixels : null,
      liveGpsCentroidY:
        liveGpsDotPixels > 0 ? liveGpsSumY / liveGpsDotPixels : null,
    };
  });
}

async function expectNoOverlappingControls(page: Page) {
  const boxes = await Promise.all([
    page.locator('header.sun-map-hud').boundingBox(),
    page.getByRole('button', { name: /field debug/i }).boundingBox(),
    page.getByTestId('active-walk-bar').boundingBox(),
    page.locator('footer.sun-map-footer').boundingBox(),
  ]);

  const valid = boxes.filter((b): b is NonNullable<typeof b> => b !== null);
  expect(valid.length).toBe(4);

  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      const a = valid[i];
      const b = valid[j];
      const overlapsX = a.x < b.x + b.width && a.x + a.width > b.x;
      const overlapsY = a.y < b.y + b.height && a.y + a.height > b.y;
      expect(overlapsX && overlapsY).toBe(false);
    }
  }
}

test.describe('PWA UI seam — Active Sun Walk & one-tap re-plan', () => {
  test('tracks live GPS dot on an active Sunny Route with no voice/haptic prompts and re-plans from updated GPS and time with zero GPS leaks', async ({
    context,
    page,
  }) => {
    await installNoPromptSpies(page);
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({
      latitude: ROUTE_START_LAT,
      longitude: ROUTE_START_LON,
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

    // Tap a destination south-east of the NW live-GPS origin on the visible map
    const canvas = page.locator('canvas.maplibregl-canvas');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Map canvas bounding box unavailable');

    await page.mouse.click(box.x + box.width * 0.78, box.y + box.height * 0.65);

    await expect(page.getByTestId('route-candidate-card').first()).toBeVisible({
      timeout: 10_000,
    });

    // Start the active Sunny Route Sun Walk
    await page.getByTestId('start-walk-button').click();
    const activeBar = page.getByTestId('active-walk-bar');
    await expect(activeBar).toBeVisible();
    await expect(activeBar).toContainText(/Sunny Route/i);
    await expectNoOverlappingControls(page);

    // Live GPS dot, active route line, and Sunny Side cues render on the map
    await expect
      .poll(
        async () => {
          const s = await sampleActiveWalkCanvas(page);
          return (
            s.liveGpsDotPixels > 15 &&
            s.routeCasingPixels > 100 &&
            s.sunnySideCuePixels > 0
          );
        },
        { intervals: [250] },
      )
      .toBe(true);
    const beforeMove = await sampleActiveWalkCanvas(page);
    expect(beforeMove.liveGpsCentroidX).not.toBeNull();

    // Move walker's stubbed GPS to a new off-route location
    await context.setGeolocation({
      latitude: ROUTE_MIDWALK_LAT,
      longitude: ROUTE_MIDWALK_LON,
    });

    // Live GPS dot updates its position on the map canvas
    await expect
      .poll(async () => {
        const s = await sampleActiveWalkCanvas(page);
        if (
          s.liveGpsCentroidX === null ||
          s.liveGpsCentroidY === null ||
          beforeMove.liveGpsCentroidX === null ||
          beforeMove.liveGpsCentroidY === null
        ) {
          return 0;
        }
        return Math.hypot(
          s.liveGpsCentroidX - beforeMove.liveGpsCentroidX,
          s.liveGpsCentroidY - beforeMove.liveGpsCentroidY,
        );
      })
      .toBeGreaterThan(20);

    // Advance clock 5 minutes and tap one-tap Re-plan
    await page.clock.setSystemTime(
      new Date(Date.parse(LISBON_MIDDAY_ISO) + 5 * 60_000),
    );
    await page.getByTestId('replan-walk-button').click();

    // Active route line updates to the fresh Sunny Route from the new GPS position
    await expect
      .poll(async () => {
        const s = await sampleActiveWalkCanvas(page);
        return (
          s.routeCasingPixels > 40 &&
          s.routePixelSignature !== beforeMove.routePixelSignature
        );
      })
      .toBe(true);

    // Zero voice or haptic prompts fired
    const promptCounts = await getPromptCounts(page);
    expect(promptCounts.speechSpeak).toBe(0);
    expect(promptCounts.vibrate).toBe(0);

    // Zero outbound requests leak either initial or updated GPS coordinates
    const forbiddenSubstrings = [
      ROUTE_START_LAT.toFixed(3),
      ROUTE_START_LON.toFixed(3),
      ROUTE_MIDWALK_LAT.toFixed(3),
      ROUTE_MIDWALK_LON.toFixed(3),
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

  test('re-plans an active Sun Loop back to original start within remaining clock before expiry and takes fastest sunlit return after expiry', async ({
    context,
    page,
  }) => {
    await installNoPromptSpies(page);
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({
      latitude: BAIXA_CENTER_LAT,
      longitude: BAIXA_CENTER_LON,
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

    // Plan and start a 15-minute Sun Loop
    await page.getByTestId('sun-loop-preset-15').click();
    await expect(page.getByTestId('route-candidate-card').first()).toBeVisible({
      timeout: 10_000,
    });
    await page.getByTestId('start-walk-button').click();

    const activeBar = page.getByTestId('active-walk-bar');
    await expect(activeBar).toBeVisible();
    await expect(activeBar).toContainText(/Sun Loop/i);
    await expect(activeBar).toContainText(/15 min left/i);
    await expectNoOverlappingControls(page);

    await expect
      .poll(
        async () => {
          const s = await sampleActiveWalkCanvas(page);
          return (
            s.liveGpsDotPixels > 15 &&
            s.routeCasingPixels > 100 &&
            s.sunnySideCuePixels > 0
          );
        },
        { intervals: [250] },
      )
      .toBe(true);
    const initialCanvas = await sampleActiveWalkCanvas(page);

    // Move walker ~200m east and advance clock 5 minutes (10 min left on loop clock)
    await context.setGeolocation({
      latitude: LOOP_MIDWALK_LAT,
      longitude: LOOP_MIDWALK_LON,
    });
    await page.clock.setSystemTime(
      new Date(Date.parse(LISBON_MIDDAY_ISO) + 5 * 60_000),
    );
    await expect(activeBar).toContainText(/10 min left/i);

    // Tap Re-plan before expiry -> targets remaining ~10 min loop clock
    await page.getByTestId('replan-walk-button').click();
    await expect(activeBar).toContainText(/Sun Loop Return/i);

    const beforeExpiryDurationText = await page
      .getByTestId('active-walk-duration')
      .innerText();
    const beforeExpiryMins = Number(beforeExpiryDurationText.match(/(\d+)/)?.[1] ?? 0);
    expect(beforeExpiryMins).toBeGreaterThanOrEqual(8);
    expect(beforeExpiryMins).toBeLessThanOrEqual(12);

    await expect
      .poll(
        async () => {
          const s = await sampleActiveWalkCanvas(page);
          return s.routePixelSignature !== initialCanvas.routePixelSignature;
        },
        { intervals: [250] },
      )
      .toBe(true);
    const preExpiryCanvas = await sampleActiveWalkCanvas(page);

    // Advance clock past loop expiry (+12 min => 17 min elapsed on a 15-min loop)
    await page.clock.setSystemTime(
      new Date(Date.parse(LISBON_MIDDAY_ISO) + 17 * 60_000),
    );
    await expect(activeBar).toContainText(/Loop time expired/i);

    // Tap Re-plan after expiry -> falls back to fastest sunlit return
    await page.getByTestId('replan-walk-button').click();
    await expect(activeBar).toContainText(/Fastest Sunlit Return/i);

    const afterExpiryDurationText = await page
      .getByTestId('active-walk-duration')
      .innerText();
    const afterExpiryMins = Number(afterExpiryDurationText.match(/(\d+)/)?.[1] ?? 99);
    expect(afterExpiryMins).toBeLessThan(beforeExpiryMins);

    await expect
      .poll(
        async () => {
          const s = await sampleActiveWalkCanvas(page);
          return s.routePixelSignature !== preExpiryCanvas.routePixelSignature;
        },
        { intervals: [250] },
      )
      .toBe(true);

    // Zero voice or haptic prompts fired
    const promptCounts = await getPromptCounts(page);
    expect(promptCounts.speechSpeak).toBe(0);
    expect(promptCounts.vibrate).toBe(0);

    // Zero outbound requests leak GPS coordinates
    const forbiddenSubstrings = [
      BAIXA_CENTER_LAT.toFixed(3),
      BAIXA_CENTER_LON.toFixed(3),
      LOOP_MIDWALK_LAT.toFixed(3),
      LOOP_MIDWALK_LON.toFixed(3),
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
