import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => path.join(__dirname, 'fixtures', name);

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      // Expected 401/403 network logs during negative password/key tests are verified via UI assertions
      if (!txt.includes('401 (Unauthorized)') && !txt.includes('403 (Forbidden)')) {
        errors.push(`console.error: ${txt}`);
      }
    }
  });
  return errors;
}

test.describe.serial('Photo Proofing v2 E2E', () => {
  let adminPage: Page;
  let shareHref = '';
  let adminErrors: string[] = [];

  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext();
    adminPage = await context.newPage();
    adminErrors = trackPageErrors(adminPage);
  });

  test.afterAll(async () => {
    expect(adminErrors).toEqual([]);
    await adminPage.context().close();
  });

  test('1. Setup, admin login, API tokens, and settings/diagnostics', async () => {
    await adminPage.goto('/');
    const setupInput = adminPage.locator('#setup-gallery-title');
    const landingForm = adminPage.locator('#open-album-form');
    await expect(setupInput.or(landingForm)).toBeVisible();

    if (await setupInput.isVisible()) {
      await setupInput.fill('Studio Playwright');
      await adminPage.locator('#setup-admin-password').fill('admin12345');
      await adminPage.getByTestId('setup-submit').click();
    } else {
      await adminPage.goto('/admin');
    }

    await expect(adminPage).toHaveURL(/\/admin$/);
    await adminPage.locator('#admin-password').fill('admin12345');
    await adminPage.getByTestId('admin-login-submit').click();
    await expect(adminPage.getByTestId('new-album-btn')).toBeVisible();

    // API Tokens: create & revoke
    await adminPage.getByTestId('nav-tokens').click();
    await adminPage.getByTestId('create-token-form').locator('input[name="name"]').fill('MCP E2E');
    await adminPage.getByTestId('create-token-form').locator('button[type="submit"]').click();
    await expect(adminPage.getByTestId('new-token-value')).toContainText(/^ppk_/);

    adminPage.once('dialog', (d) => d.accept());
    await adminPage.locator('[data-revoke-token]').first().click();
    await expect(adminPage.getByText('Unieważniony', { exact: true })).toBeVisible();

    // Settings & Diagnostics
    await adminPage.getByTestId('nav-settings').click();
    await adminPage.locator('#settings-form input[name="contactTelegram"]').fill('@studio_pw');
    await adminPage.locator('#settings-form input[name="contactWhatsapp"]').fill('+48 500 600 700');
    await adminPage.locator('#settings-form button[type="submit"]').click();
    await expect(adminPage.getByText('Zapisano ustawienia.')).toBeVisible();
    await expect(adminPage.getByText('SQLite: tryb wal')).toBeVisible();
    await expect(adminPage.getByText('spójność ok')).toBeVisible();
  });

  test('2. Create password-protected album, upload 3 encrypted photos, set cover, and bulk delete', async () => {
    await adminPage.getByTestId('nav-albums').click();
    await adminPage.getByTestId('new-album-btn').click();

    await adminPage.locator('#album-public-title').fill('Ania & Marek');
    await adminPage.locator('#album-internal-name').fill('Pakiet Złoty - uwagi admina');
    await adminPage.getByTestId('generate-album-pw-btn').click();
    const generatedPw = await adminPage.locator('#album-password').inputValue();
    expect(generatedPw.length).toBeGreaterThanOrEqual(12);

    await adminPage.locator('#album-password').fill('klient123');
    await adminPage.getByTestId('album-modal-submit').click();

    await expect(adminPage).toHaveURL(/\/admin\/albums\/\d+$/);
    await adminPage.getByTestId('upload-file-input').setInputFiles([
      fixture('sample1.jpg'),
      fixture('sample2.jpg'),
      fixture('sample3.jpg'),
    ]);
    await adminPage.getByTestId('upload-submit').click();
    await expect(adminPage.getByText('Pomyślnie zaszyfrowano i wysłano 3 zdjęć.')).toBeVisible();

    await adminPage.getByTestId('tab-photos').click();
    const cards = adminPage.getByTestId('photo-card');
    await expect(cards).toHaveCount(3);

    // Confirm thumbnails decrypted into blob: URLs
    await expect(async () => {
      for (let i = 0; i < 3; i++) {
        const img = cards.nth(i).locator('img');
        const src = await img.getAttribute('src');
        expect(src).toMatch(/^blob:/);
        const width = await img.evaluate((el: HTMLImageElement) => el.naturalWidth);
        expect(width).toBeGreaterThan(0);
      }
    }).toPass();

    // Set sample2.jpg as cover, bulk-delete sample3.jpg
    await adminPage.locator('[data-testid="photo-card"]:has-text("sample2.jpg")').getByTestId('set-cover-btn').click();
    await expect(adminPage.getByText('Zmieniono okładkę albumu.')).toBeVisible();

    await adminPage.locator('[data-testid="photo-card"]:has-text("sample3.jpg")').getByTestId('photo-check').check();
    adminPage.once('dialog', (d) => d.accept());
    await adminPage.getByTestId('bulk-delete-btn').click();
    await expect(cards).toHaveCount(2);

    shareHref = (await adminPage.getByTestId('client-share-link').getAttribute('href')) ?? '';
    expect(shareHref).toMatch(/\/album\/[a-f0-9]+#.+/);
  });

  test('3. Client gallery: password gate, wrong key check, localStorage persistence, Lightbox, submit, and ZIP', async ({ browser }) => {
    const clientContext = await browser.newContext({ acceptDownloads: true });
    const clientPage = await clientContext.newPage();
    const clientErrors = trackPageErrors(clientPage);

    try {
      await clientPage.goto(shareHref);
      await expect(clientPage.getByTestId('album-unlock-form')).toBeVisible();

      // Wrong password rejected
      await clientPage.locator('#album-pw-input').fill('zle-haslo');
      await clientPage.getByRole('button', { name: 'Odblokuj galerię' }).click();
      await expect(clientPage.getByText('Nieprawidłowe hasło do albumu.')).toBeVisible();

      // Correct password unlocks
      await clientPage.locator('#album-pw-input').fill('klient123');
      await clientPage.getByRole('button', { name: 'Odblokuj galerię' }).click();

      const clientCards = clientPage.getByTestId('client-photo-card');
      await expect(clientCards).toHaveCount(2);
      await expect(clientPage.getByText('sample1.jpg')).toBeVisible();
      await expect(clientPage.getByText('sample2.jpg')).toBeVisible();

      // Normalized footer contact links
      await expect(clientPage.locator('a[href="https://t.me/studio_pw"]')).toBeVisible();
      await expect(clientPage.locator('a[href="https://wa.me/48500600700"]')).toBeVisible();

      // Wrong 32-byte key in URL hash shows explicit error
      const wrongKeyUrl = shareHref.split('#')[0] + '#' + '0'.repeat(64);
      const badKeyPage = await clientContext.newPage();
      await badKeyPage.goto(wrongKeyUrl);
      await expect(badKeyPage.getByText('Klucz w linku nie pasuje do tego albumu.')).toBeVisible();
      await badKeyPage.close();

      // Select sample1.jpg, add per-photo note, fill form, reload and verify localStorage persistence
      await clientCards.nth(0).getByTestId('photo-select-btn').click();
      await clientCards.nth(0).getByTestId('photo-note-btn').click();
      await clientPage.locator('#note-modal-input').fill('Usunąć cień');
      await clientPage.getByTestId('note-modal-save').click();

      await clientPage.locator('input[name="name"]').fill('Kasia Klient');
      await clientPage.locator('input[name="telegram"]').fill('@kasia_pw');

      await clientPage.reload();
      await expect(clientPage.getByTestId('filter-selected')).toContainText('Wybrane (1)');
      await expect(clientCards.nth(0).getByTestId('photo-note-preview')).toContainText('Usunąć cień');
      await expect(clientPage.locator('input[name="name"]')).toHaveValue('Kasia Klient');

      // Filter to Selected -> open Lightbox -> verify filtered counter & full image -> update note -> close
      await clientPage.getByTestId('filter-selected').click();
      await expect(clientCards).toHaveCount(1);
      await clientCards.nth(0).locator('[data-open-lb]').click();

      await expect(clientPage.getByTestId('lightbox-modal')).toBeVisible();
      await expect(clientPage.getByTestId('lightbox-counter')).toHaveText('1 / 1');
      await expect(clientPage.getByTestId('lightbox-filename')).toHaveText('sample1.jpg');
      await expect(async () => {
        const w = await clientPage.getByTestId('lightbox-img').evaluate((el: HTMLImageElement) => el.naturalWidth);
        expect(w).toBeGreaterThan(0);
      }).toPass();

      await clientPage.getByTestId('lightbox-note-input').fill('Usunąć cień i ocieplić');
      await clientPage.keyboard.press('Escape');
      await expect(clientPage.getByTestId('lightbox-modal')).toBeHidden();
      await expect(clientCards.nth(0).getByTestId('photo-note-preview')).toContainText('Usunąć cień i ocieplić');

      // Submit order & verify ZIP download
      await clientPage.getByTestId('order-submit').click();
      await expect(clientPage.getByTestId('result-modal')).toBeVisible();
      await expect(clientPage.getByText('Wybór został wysłany!')).toBeVisible();

      const downloadPromise = clientPage.waitForEvent('download');
      await clientPage.getByTestId('result-zip-btn').click();
      const download = await downloadPromise;
      const zipPath = await download.path();
      expect(zipPath).toBeTruthy();
      expect(fs.statSync(zipPath!).size).toBeGreaterThan(100);

      expect(clientErrors).toEqual([]);
    } finally {
      await clientContext.close();
    }
  });

  test('4. Admin reviews selection, updates status, and deletes selection', async () => {
    await adminPage.reload();
    await expect(adminPage.getByTestId('tab-selections')).toContainText('Wybory klientów (1)');

    const selCard = adminPage.getByTestId('selection-card').first();
    await expect(selCard).toContainText('Kasia Klient');
    await expect(selCard).toContainText('TG: @kasia_pw');
    await expect(selCard).toContainText('Usunąć cień i ocieplić');
    await expect(async () => {
      const w = await selCard.locator('img').first().evaluate((el: HTMLImageElement) => el.naturalWidth);
      expect(w).toBeGreaterThan(0);
    }).toPass();

    await selCard.getByTestId('selection-status-select').selectOption('completed');
    await expect(adminPage.getByText('Zaktualizowano status wyboru')).toBeVisible();

    await adminPage.reload();
    await expect(adminPage.getByTestId('selection-status-select').first()).toHaveValue('completed');

    adminPage.once('dialog', (d) => d.accept());
    await adminPage.getByTestId('delete-selection-btn').first().click();
    await expect(adminPage.getByTestId('tab-selections')).toContainText('Wybory klientów (0)');
  });

  test('5. Admin preview bypasses album password, rotating password revokes client access, and sensitive flag hides album', async ({ browser }) => {
    // Logged-in admin opening shareHref has direct preview access without entering album password
    const adminPreviewTab = await adminPage.context().newPage();
    await adminPreviewTab.goto(shareHref);
    await expect(adminPreviewTab.getByTestId('client-photo-card')).toHaveCount(2);
    await adminPreviewTab.close();

    // Non-admin client must unlock with current password; admin rotating password revokes access and sensitive flag hides album
    const clientContext = await browser.newContext();
    const clientPage = await clientContext.newPage();
    const clientErrors = trackPageErrors(clientPage);
    try {
      await clientPage.goto(shareHref);
      await clientPage.locator('#album-pw-input').fill('klient123');
      await clientPage.getByRole('button', { name: 'Odblokuj galerię' }).click();
      await expect(clientPage.getByTestId('client-photo-card')).toHaveCount(2);

      await adminPage.getByTestId('nav-albums').click();
      const card = adminPage.locator('[data-testid="album-card"]:has-text("Ania & Marek")').first();
      await card.locator('[data-edit-album]').click();
      await adminPage.locator('#album-password').fill('nowe-haslo-456');
      await adminPage.getByTestId('album-sensitive-checkbox').check();
      await adminPage.getByTestId('album-modal-submit').click();
      await expect(adminPage.getByText('Zaktualizowano album.')).toBeVisible();

      // Sensitive album is hidden by default until toggle-sensitive-btn is clicked
      await expect(adminPage.locator('[data-testid="album-card"]:has-text("Ania & Marek")')).toHaveCount(0);
      await adminPage.getByTestId('toggle-sensitive-btn').click();
      const revealedCard = adminPage.locator('[data-testid="album-card"]:has-text("Ania & Marek")').first();
      await expect(revealedCard).toBeVisible();
      await expect(revealedCard.getByTestId('sensitive-badge')).toBeVisible();

      await clientPage.reload();
      await expect(clientPage.getByTestId('album-unlock-form')).toBeVisible();

      await clientPage.locator('#album-pw-input').fill('klient123');
      await clientPage.getByRole('button', { name: 'Odblokuj galerię' }).click();
      await expect(clientPage.getByText('Nieprawidłowe hasło do albumu.')).toBeVisible();

      await clientPage.locator('#album-pw-input').fill('nowe-haslo-456');
      await clientPage.getByRole('button', { name: 'Odblokuj galerię' }).click();
      await expect(clientPage.getByTestId('client-photo-card')).toHaveCount(2);

      expect(clientErrors).toEqual([]);
    } finally {
      await clientContext.close();
    }
  });

  test('6. Dark mode is enabled by default and toggles persistently', async () => {
    await adminPage.goto('/admin');
    await expect(adminPage.locator('html')).toHaveClass(/\bdark\b/);

    await adminPage.getByTestId('theme-toggle').click();
    await expect(adminPage.locator('html')).not.toHaveClass(/\bdark\b/);

    await adminPage.reload();
    await expect(adminPage.locator('html')).not.toHaveClass(/\bdark\b/);

    await adminPage.getByTestId('theme-toggle').click();
    await expect(adminPage.locator('html')).toHaveClass(/\bdark\b/);
  });
});
