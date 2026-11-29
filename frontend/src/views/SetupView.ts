import { api, ApiClientError } from '../lib/api';
import { escHtml } from '../lib/dom';
import { icon, renderIcons } from '../lib/icons';

export async function renderSetupOrLanding(
  root: HTMLElement,
  navigate: (path: string) => void
): Promise<void> {
  root.innerHTML = `<div class="max-w-md mx-auto mt-20 p-6 text-sm text-neutral-500">Ładowanie...</div>`;

  let status;
  try {
    status = await api.getStatus();
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Nie można połączyć z API.';
    root.innerHTML = `<div class="max-w-md mx-auto mt-20 p-6 bg-white border border-red-200 rounded-lg text-sm text-red-700">${escHtml(msg)}</div>`;
    return;
  }

  if (status.installed) {
    root.innerHTML = `
      <div class="min-h-screen flex items-center justify-center p-4">
        <div class="w-full max-w-md bg-white border border-neutral-200 rounded-xl p-6 space-y-6">
          <div class="flex items-center gap-3">
            <div class="p-2.5 bg-neutral-900 text-white rounded-lg">${icon('Camera', 'w-5 h-5')}</div>
            <div>
              <h1 class="text-lg font-semibold">Photo Proofing v2</h1>
              <p class="text-xs text-neutral-500">PHP ${escHtml(status.phpVersion)} • API v${escHtml(status.version)}</p>
            </div>
          </div>

          <form id="open-album-form" class="space-y-3">
            <label class="block text-xs font-medium text-neutral-700">Otwórz galerię klienta (wklej link lub slug albumu)</label>
            <div class="flex gap-2">
              <input id="album-slug-input" type="text" placeholder="np. a1b2c3d4e5f6a7b8 lub pełny URL"
                class="flex-1 px-3 py-2 text-sm border border-neutral-300 rounded-lg focus:outline-none focus:border-neutral-900" />
              <button type="submit" class="px-4 py-2 text-sm font-medium bg-neutral-900 text-white rounded-lg hover:bg-neutral-800">
                Otwórz
              </button>
            </div>
          </form>

          <div class="pt-4 border-t border-neutral-200 flex items-center justify-between">
            <span class="text-xs text-neutral-500">Zarządzanie sesjami i albumami</span>
            <a href="/admin" data-nav="/admin" class="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium border border-neutral-300 rounded-lg hover:bg-neutral-100">
              ${icon('Lock', 'w-4 h-4')}
              Panel Administratora
            </a>
          </div>
        </div>
      </div>
    `;
    renderIcons();

    const form = root.querySelector<HTMLFormElement>('#open-album-form');
    const input = root.querySelector<HTMLInputElement>('#album-slug-input');
    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      const raw = input?.value.trim() ?? '';
      if (!raw) return;
      if (raw.startsWith('http://') || raw.startsWith('https://')) {
        try {
          const url = new URL(raw);
          navigate(url.pathname + url.search + url.hash);
          return;
        } catch {
          // treat as slug
        }
      }
      const clean = raw.replace(/^\/+/, '');
      navigate(clean.startsWith('album/') ? `/${clean}` : `/album/${clean}`);
    });
    return;
  }

  root.innerHTML = `
    <div class="min-h-screen flex items-center justify-center p-4">
      <div class="w-full max-w-lg bg-white border border-neutral-200 rounded-xl p-6 space-y-5">
        <div class="flex items-center gap-3">
          <div class="p-2.5 bg-neutral-900 text-white rounded-lg">${icon('Camera', 'w-5 h-5')}</div>
          <div>
            <h1 class="text-lg font-semibold">Instalacja Photo Proofing v2</h1>
            <p class="text-xs text-neutral-500">Jednorazowa konfiguracja początkowa (PHP ${escHtml(status.phpVersion)})</p>
          </div>
        </div>

        <div id="setup-error" class="hidden p-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg"></div>

        <form id="setup-form" data-testid="setup-form" class="space-y-4">
          <div>
            <label for="setup-gallery-title" class="block text-xs font-medium text-neutral-700 mb-1">Nazwa studia / galerii *</label>
            <input id="setup-gallery-title" name="galleryTitle" type="text" required value="Photo Proofing"
              class="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg focus:outline-none focus:border-neutral-900" />
          </div>
          <div>
            <label for="setup-admin-password" class="block text-xs font-medium text-neutral-700 mb-1">Hasło administratora * (min. 8 znaków)</label>
            <input id="setup-admin-password" name="adminPassword" type="password" required minlength="8" autocomplete="new-password"
              class="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg focus:outline-none focus:border-neutral-900" />
          </div>

          <details class="border border-neutral-200 rounded-lg p-3">
            <summary class="text-xs font-medium text-neutral-700 cursor-pointer">Opcjonalne linki kontaktowe i Telegram</summary>
            <div class="mt-3 space-y-2.5 text-sm">
              <input name="contactTelegram" type="text" placeholder="Telegram (@nick lub https://t.me/...)" class="w-full px-3 py-1.5 border border-neutral-300 rounded-lg" />
              <input name="contactWhatsapp" type="text" placeholder="WhatsApp (+48...)" class="w-full px-3 py-1.5 border border-neutral-300 rounded-lg" />
              <input name="contactInstagram" type="text" placeholder="Instagram (@nick)" class="w-full px-3 py-1.5 border border-neutral-300 rounded-lg" />
              <input name="contactFacebook" type="text" placeholder="Facebook (nazwa lub URL)" class="w-full px-3 py-1.5 border border-neutral-300 rounded-lg" />
              <label class="flex items-center gap-2 text-xs text-neutral-700 pt-1">
                <input name="telegramBotEnabled" type="checkbox" class="rounded border-neutral-300" />
                Włącz powiadomienia bota Telegram
              </label>
              <input name="telegramBotToken" type="text" placeholder="Telegram Bot Token" class="w-full px-3 py-1.5 border border-neutral-300 rounded-lg" />
              <input name="telegramChatId" type="text" placeholder="Telegram Chat ID" class="w-full px-3 py-1.5 border border-neutral-300 rounded-lg" />
            </div>
          </details>

          <button id="setup-submit" data-testid="setup-submit" type="submit"
            class="w-full py-2.5 px-4 text-sm font-medium bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 inline-flex items-center justify-center gap-2">
            ${icon('Check', 'w-4 h-4')}
            Zainstaluj i przejdź do panelu
          </button>
        </form>
      </div>
    </div>
  `;
  renderIcons();

  const form = root.querySelector<HTMLFormElement>('#setup-form');
  const errBox = root.querySelector<HTMLDivElement>('#setup-error');
  const submitBtn = root.querySelector<HTMLButtonElement>('#setup-submit');

  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!form || !errBox || !submitBtn) return;
    errBox.classList.add('hidden');
    submitBtn.disabled = true;

    const fd = new FormData(form);
    try {
      await api.setup({
        galleryTitle: String(fd.get('galleryTitle') ?? ''),
        adminPassword: String(fd.get('adminPassword') ?? ''),
        contactTelegram: String(fd.get('contactTelegram') ?? ''),
        contactWhatsapp: String(fd.get('contactWhatsapp') ?? ''),
        contactInstagram: String(fd.get('contactInstagram') ?? ''),
        contactFacebook: String(fd.get('contactFacebook') ?? ''),
        telegramBotEnabled: fd.get('telegramBotEnabled') === 'on',
        telegramBotToken: String(fd.get('telegramBotToken') ?? ''),
        telegramChatId: String(fd.get('telegramChatId') ?? ''),
      });
      navigate('/admin');
    } catch (err) {
      errBox.textContent = err instanceof ApiClientError ? err.message : 'Błąd instalacji.';
      errBox.classList.remove('hidden');
      submitBtn.disabled = false;
    }
  });
}
