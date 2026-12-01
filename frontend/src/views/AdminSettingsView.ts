import { api, ApiClientError } from '../lib/api';
import { escHtml, formatUtcDate } from '../lib/dom';
import { icon, renderIcons } from '../lib/icons';

export async function renderAdminSettings(container: HTMLElement): Promise<void> {
  container.innerHTML = `<div class="text-sm text-neutral-500 dark:text-neutral-400">Ładowanie ustawień i diagnostyki...</div>`;

  const [{ settings }, diag] = await Promise.all([api.getSettings(), api.getDiagnostics()]);

  const render = (banner = '', isError = false): void => {
    container.innerHTML = `
      <div class="space-y-6">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 class="text-xl font-semibold">Ustawienia i Diagnostyka</h1>
            <p class="text-xs text-neutral-500 dark:text-neutral-400">Konfiguracja kontaktów, powiadomień Telegram, hasła admina i kontrola stanu serwera.</p>
          </div>
          <a href="/api/v1/settings/backup-db"
            class="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800">
            ${icon('Database', 'w-4 h-4')}
            Pobierz backup SQLite
          </a>
        </div>

        <div class="${banner ? '' : 'hidden'} p-3 text-sm rounded-lg border ${
          isError
            ? 'bg-red-50 dark:bg-red-950/50 border-red-200 dark:border-red-800/70 text-red-700 dark:text-red-300'
            : 'bg-white dark:bg-neutral-900 border-neutral-200 dark:border-neutral-800 text-neutral-800 dark:text-neutral-200'
        }">${escHtml(banner)}</div>

        <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <form id="settings-form" class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-5 space-y-4">
            <h2 class="font-semibold text-sm">Dane studia i Telegram</h2>
            <div>
              <label class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Nazwa galerii</label>
              <input name="galleryTitle" type="text" required value="${escHtml(settings.galleryTitle)}"
                class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
              <div>
                <label class="block text-xs text-neutral-600 dark:text-neutral-400 mb-1">Telegram (@nick lub URL)</label>
                <input name="contactTelegram" type="text" value="${escHtml(settings.contactTelegram)}" class="w-full px-3 py-1.5 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
              </div>
              <div>
                <label class="block text-xs text-neutral-600 dark:text-neutral-400 mb-1">WhatsApp (numer +48... lub URL)</label>
                <input name="contactWhatsapp" type="text" value="${escHtml(settings.contactWhatsapp)}" class="w-full px-3 py-1.5 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
              </div>
              <div>
                <label class="block text-xs text-neutral-600 dark:text-neutral-400 mb-1">Instagram (@nick lub URL)</label>
                <input name="contactInstagram" type="text" value="${escHtml(settings.contactInstagram)}" class="w-full px-3 py-1.5 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
              </div>
              <div>
                <label class="block text-xs text-neutral-600 dark:text-neutral-400 mb-1">Facebook (nazwa lub URL)</label>
                <input name="contactFacebook" type="text" value="${escHtml(settings.contactFacebook)}" class="w-full px-3 py-1.5 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
              </div>
              <div class="sm:col-span-2">
                <label class="block text-xs text-neutral-600 dark:text-neutral-400 mb-1">Signal (nazwa lub signal.me URL)</label>
                <input name="contactSignal" type="text" value="${escHtml(settings.contactSignal)}" class="w-full px-3 py-1.5 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
              </div>
            </div>

            <div class="pt-3 border-t border-neutral-200 dark:border-neutral-800 space-y-3">
              <label class="flex items-center gap-2 text-xs font-medium text-neutral-800 dark:text-neutral-200">
                <input name="telegramBotEnabled" type="checkbox" ${settings.telegramBotEnabled ? 'checked' : ''} />
                Włącz powiadomienia bota Telegram o nowych wyborach
              </label>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                <input name="telegramBotToken" type="text" placeholder="Bot Token" value="${escHtml(settings.telegramBotToken)}" class="w-full px-3 py-1.5 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
                <input name="telegramChatId" type="text" placeholder="Chat ID" value="${escHtml(settings.telegramChatId)}" class="w-full px-3 py-1.5 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
              </div>
            </div>

            <div class="pt-3 border-t border-neutral-200 dark:border-neutral-800 space-y-1.5">
              <label class="block text-xs font-medium text-neutral-700 dark:text-neutral-300">LiteSpeed Internal Prefix (opcjonalny offload plików)</label>
              <input name="litespeedInternalPrefix" type="text" placeholder="np. /_internal_photos (puste = standardowe readfile PHP)"
                value="${escHtml(settings.litespeedInternalPrefix)}" class="w-full px-3 py-1.5 text-sm font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
              <p class="text-[11px] text-neutral-500 dark:text-neutral-400">Ustaw tylko, jeśli skonfigurowano kontekst wewnętrzny na serwerze LiteSpeed / OpenLiteSpeed.</p>
            </div>

            <div class="pt-3 border-t border-neutral-200 dark:border-neutral-800 space-y-3">
              <div>
                <h3 class="text-xs font-semibold text-neutral-800 dark:text-neutral-200">Worker AI i Webhook (koperta RSA + automatyczna ocena zdjęć)</h3>
                <p class="text-[11px] text-neutral-500 dark:text-neutral-400">Wklej klucz publiczny wygenerowany na komputerze z GPU, aby upload z terenu automatycznie szyfrował klucz albumu dla workera.</p>
              </div>
              <div>
                <label class="block text-xs text-neutral-600 dark:text-neutral-400 mb-1">Klucz publiczny workera AI (PEM)</label>
                <textarea name="aiWorkerPublicKey" rows="3" placeholder="-----BEGIN PUBLIC KEY-----&#10;...&#10;-----END PUBLIC KEY-----"
                  class="w-full px-3 py-1.5 text-xs font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg">${escHtml(settings.aiWorkerPublicKey ?? '')}</textarea>
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                <div>
                  <label class="block text-xs text-neutral-600 dark:text-neutral-400 mb-1">URL webhooka AI (opcjonalnie)</label>
                  <input name="aiWebhookUrl" type="url" placeholder="https://twoj-worker.ts.net/webhook"
                    value="${escHtml(settings.aiWebhookUrl ?? '')}" class="w-full px-3 py-1.5 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
                </div>
                <div>
                  <label class="block text-xs text-neutral-600 dark:text-neutral-400 mb-1">Sekret HMAC webhooka</label>
                  <input name="aiWebhookSecret" type="text" placeholder="Sekret HMAC-SHA256"
                    value="${escHtml(settings.aiWebhookSecret ?? '')}" class="w-full px-3 py-1.5 bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
                </div>
              </div>
              <div>
                <label class="block text-xs text-neutral-600 dark:text-neutral-400 mb-1">Domyślny próg jakości AI (0.0 – 1.0)</label>
                <input name="aiDefaultQualityThreshold" type="number" min="0" max="1" step="0.01"
                  value="${escHtml(String(settings.aiDefaultQualityThreshold ?? 0.45))}" class="w-36 px-3 py-1.5 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
              </div>
            </div>

            <button type="submit" class="px-4 py-2 text-xs font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200">
              Zapisz ustawienia
            </button>
          </form>

          <div class="space-y-6">
            <form id="password-form" class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-5 space-y-3">
              <h2 class="font-semibold text-sm">Zmiana hasła administratora</h2>
              <p class="text-xs text-neutral-500 dark:text-neutral-400">Wszystkie klucze w sejfie zostaną atomowo przeliczone na nowe hasło.</p>
              <input name="currentPassword" type="password" required placeholder="Obecne hasło" autocomplete="current-password"
                class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
              <input name="newPassword" type="password" required minlength="8" placeholder="Nowe hasło (min. 8 znaków)" autocomplete="new-password"
                class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
              <input name="confirmPassword" type="password" required minlength="8" placeholder="Powtórz nowe hasło" autocomplete="new-password"
                class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
              <button type="submit" class="px-4 py-2 text-xs font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200">
                Zmień hasło
              </button>
            </form>

            <div class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-5 space-y-3">
              <div class="flex items-center justify-between">
                <h2 class="font-semibold text-sm inline-flex items-center gap-1.5">
                  ${icon('Activity', 'w-4 h-4')}
                  Diagnostyka systemu
                </h2>
                <button id="diag-test-btn" type="button" class="px-3 py-1.5 text-xs border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800">
                  Uruchom autotest zapisu
                </button>
              </div>
              <div class="text-xs space-y-1.5 text-neutral-700 dark:text-neutral-300">
                <div>PHP: <strong>${escHtml(diag.phpVersion)}</strong> • Limity: upload <code>${escHtml(diag.ini.uploadMaxFilesize)}</code> / post <code>${escHtml(diag.ini.postMaxSize)}</code></div>
                <div>SQLite: tryb <code>${escHtml(diag.sqlite.journalMode)}</code> • spójność <code>${escHtml(diag.sqlite.integrityCheck)}</code></div>
                <div>Rekordy: albumy <strong>${diag.counts.albums}</strong>, zdjęcia <strong>${diag.counts.photos}</strong>, wybory <strong>${diag.counts.selections}</strong>, tokeny <strong>${diag.counts.apiTokens}</strong></div>
                <div class="flex flex-wrap gap-1.5 pt-1">
                  ${Object.entries(diag.extensions)
                    .map(
                      ([ext, ok]) =>
                        `<span class="px-2 py-0.5 rounded text-[11px] ${ok ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-200' : 'bg-red-100 dark:bg-red-900/50 text-red-700 dark:text-red-300'}">${escHtml(ext)}</span>`
                    )
                    .join('')}
                </div>
                <div class="flex flex-wrap gap-1.5">
                  ${Object.entries(diag.writableDirs)
                    .map(
                      ([dir, ok]) =>
                        `<span class="px-2 py-0.5 rounded text-[11px] ${ok ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-200' : 'bg-red-100 dark:bg-red-900/50 text-red-700 dark:text-red-300'}">dir:${escHtml(dir)}</span>`
                    )
                    .join('')}
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-5 space-y-3">
          <h2 class="font-semibold text-sm">Ostatnie zdarzenia (Audit Log)</h2>
          <div class="max-h-64 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800 text-xs">
            ${diag.recentLogs
              .map(
                (log) => `
              <div class="py-2 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span class="px-1.5 py-0.5 rounded text-[10px] uppercase bg-neutral-100 dark:bg-neutral-800 text-neutral-700 dark:text-neutral-300 mr-1.5">${escHtml(log.level)}</span>
                  <span class="font-medium">${escHtml(log.event)}</span>
                  <span class="text-neutral-400 dark:text-neutral-500 ml-1">(${escHtml(log.actor)})</span>
                </div>
                <span class="text-neutral-400 dark:text-neutral-500">${escHtml(formatUtcDate(log.created_at))}</span>
              </div>`
              )
              .join('')}
          </div>
        </div>
      </div>
    `;
    renderIcons();

    container.querySelector<HTMLFormElement>('#settings-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget as HTMLFormElement);
      try {
        const res = await api.updateSettings({
          galleryTitle: String(fd.get('galleryTitle') ?? ''),
          contactTelegram: String(fd.get('contactTelegram') ?? ''),
          contactWhatsapp: String(fd.get('contactWhatsapp') ?? ''),
          contactInstagram: String(fd.get('contactInstagram') ?? ''),
          contactFacebook: String(fd.get('contactFacebook') ?? ''),
          contactSignal: String(fd.get('contactSignal') ?? ''),
          telegramBotEnabled: fd.get('telegramBotEnabled') === 'on',
          telegramBotToken: String(fd.get('telegramBotToken') ?? ''),
          telegramChatId: String(fd.get('telegramChatId') ?? ''),
          litespeedInternalPrefix: String(fd.get('litespeedInternalPrefix') ?? ''),
          aiWorkerPublicKey: String(fd.get('aiWorkerPublicKey') ?? ''),
          aiWebhookUrl: String(fd.get('aiWebhookUrl') ?? ''),
          aiWebhookSecret: String(fd.get('aiWebhookSecret') ?? ''),
          aiDefaultQualityThreshold: Number(fd.get('aiDefaultQualityThreshold') ?? 0.45),
        });
        Object.assign(settings, res.settings);
        render('Zapisano ustawienia.');
      } catch (err) {
        render(err instanceof ApiClientError ? err.message : 'Błąd zapisu ustawień.', true);
      }
    });

    container.querySelector<HTMLFormElement>('#password-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget as HTMLFormElement;
      const fd = new FormData(form);
      const currentPw = String(fd.get('currentPassword') ?? '');
      const newPw = String(fd.get('newPassword') ?? '');
      const confirmPw = String(fd.get('confirmPassword') ?? '');
      if (newPw !== confirmPw) {
        render('Nowe hasła nie są identyczne.', true);
        return;
      }
      try {
        await api.changePassword(currentPw, newPw);
        form.reset();
        render('Hasło zostało zmienione, a sejf kluczy przeliczony.');
      } catch (err) {
        render(err instanceof ApiClientError ? err.message : 'Błąd zmiany hasła.', true);
      }
    });

    container.querySelector('#diag-test-btn')?.addEventListener('click', async () => {
      try {
        const res = await api.runDiagnosticsTest();
        render(`Autotest OK (DB: ${res.dbWrite}, Storage: ${res.storageWrite}).`);
      } catch (err) {
        render(err instanceof ApiClientError ? err.message : 'Autotest nie powiódł się.', true);
      }
    });
  };

  render();
}
