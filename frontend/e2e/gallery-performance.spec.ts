import { expect, test } from '@playwright/test';
import { seedAlbumWithPhotos } from '../../scripts/seed-30-photos.mjs';

test('30-photo client gallery: thumbnail bundle, Cache API offline reload, Web Worker decryption, and fast Lightbox', async ({
  browser,
}, testInfo) => {
  const baseUrl = String(testInfo.project.use.baseURL || 'http://127.0.0.1:18082');
  const seeded = await seedAlbumWithPhotos({
    baseUrl,
    adminPassword: 'admin12345',
    albumName: 'Playwright 30-Photo Perf',
    publicTitle: 'Wydajnosc Galerii (30 zdjec)',
    count: 30,
  });

  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors: string[] = [];
  const fullRequests: string[] = [];
  const thumbFileRequests: string[] = [];
  const bundleRequests: string[] = [];

  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') pageErrors.push(msg.text());
  });
  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('/file?variant=full')) {
      fullRequests.push(url);
    } else if (url.includes('/file?variant=thumb')) {
      thumbFileRequests.push(url);
    } else if (url.includes('/thumb-bundles/')) {
      bundleRequests.push(url);
    }
  });

  try {
    await page.goto(seeded.shareUrl);

    const cards = page.getByTestId('client-photo-card');
    await expect(cards).toHaveCount(30);
    await expect(page.getByText('IMG_001.jpg', { exact: true })).toBeVisible();

    // 1. Verify zero DOM teardown on selection toggle and single bundle request (0 individual thumb requests)
    await expect(async () => {
      const src = await cards.nth(0).locator('img').getAttribute('src');
      expect(src).toMatch(/^blob:/);
    }).toPass();

    expect(bundleRequests.length).toBe(1);
    expect(thumbFileRequests.length).toBe(0);

    await cards.nth(0).locator('img').evaluate((el) => {
      el.setAttribute('data-dom-marker', 'same-node');
    });

    await cards.nth(1).getByTestId('photo-select-btn').click();
    await expect(page.getByTestId('filter-selected')).toContainText('Wybrane (1)');
    const markerAfterSelect = await cards.nth(0).locator('img').getAttribute('data-dom-marker');
    expect(markerAfterSelect).toBe('same-node');

    // 2. Open Lightbox on photo #1 and verify lookahead preloading fires immediately
    fullRequests.length = 0;
    await cards.nth(0).locator('[data-open-lb]').click();
    await expect(page.getByTestId('lightbox-modal')).toBeVisible();
    await expect(page.getByTestId('lightbox-filename')).toHaveText('IMG_001.jpg');
    await expect(async () => {
      const w = await page.getByTestId('lightbox-img').evaluate((el: HTMLImageElement) => el.naturalWidth);
      expect(w).toBe(1600);
    }).toPass();

    // Lookahead window [+1, +2, +3, -1, -2] should have triggered >= 4 full requests for photo #1 alone
    await expect(async () => {
      expect(fullRequests.length).toBeGreaterThanOrEqual(4);
    }).toPass();

    // Give lookahead a brief moment to finish pre-decoding the next frames, then step 15 times
    await page.waitForTimeout(450);

    const stepTimesMs: number[] = [];
    for (let step = 2; step <= 16; step++) {
      const expectedName = `IMG_${String(step).padStart(3, '0')}.jpg`;
      const t0 = performance.now();
      await page.keyboard.press('ArrowRight');
      await expect(page.getByTestId('lightbox-filename')).toHaveText(expectedName);
      await expect(async () => {
        const ready = await page.getByTestId('lightbox-img').evaluate((el: HTMLImageElement) => {
          return el.complete && el.naturalWidth === 1600 && !el.classList.contains('opacity-60');
        });
        expect(ready).toBe(true);
      }).toPass();
      const elapsed = performance.now() - t0;
      stepTimesMs.push(Math.round(elapsed));
      // Brief natural pause (120ms) simulating human browsing while lookahead preloads ahead
      await page.waitForTimeout(120);
    }

    const sorted = [...stepTimesMs].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    console.log(
      `[Perf 30-photo Lightbox 15 steps] min=${sorted[0]}ms median=${median}ms max=${sorted[sorted.length - 1]}ms steps=${stepTimesMs.join(',')}`
    );
    expect(median).toBeLessThan(150);

    // 3. Close Lightbox and verify scrolling to photo #30 renders cleanly
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('lightbox-modal')).toBeHidden();

    const lastCard = cards.nth(29);
    await lastCard.scrollIntoViewIfNeeded();
    await expect(page.getByText('IMG_030.jpg', { exact: true })).toBeVisible();
    await expect(async () => {
      const w = await lastCard.locator('img').evaluate((el: HTMLImageElement) => el.naturalWidth);
      expect(w).toBeGreaterThan(0);
    }).toPass();

    // 4. Reload page with reset network counters: 0 bundle/thumb requests should hit network (Cache API)
    bundleRequests.length = 0;
    thumbFileRequests.length = 0;
    await page.reload();

    await expect(cards).toHaveCount(30);
    await expect(async () => {
      const w = await cards.nth(0).locator('img').evaluate((el: HTMLImageElement) => el.naturalWidth);
      expect(w).toBeGreaterThan(0);
    }).toPass();

    await cards.nth(29).scrollIntoViewIfNeeded();
    await expect(async () => {
      const w = await cards.nth(29).locator('img').evaluate((el: HTMLImageElement) => el.naturalWidth);
      expect(w).toBeGreaterThan(0);
    }).toPass();

    expect(bundleRequests.length).toBe(0);
    expect(thumbFileRequests.length).toBe(0);

    expect(pageErrors).toEqual([]);
  } finally {
    await context.close();
  }
});
