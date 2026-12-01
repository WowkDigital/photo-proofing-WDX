import { api, ApiClientError } from '../lib/api';
import { copyToClipboard, escHtml } from '../lib/dom';
import { icon, renderIcons } from '../lib/icons';

export async function renderAdminVault(container: HTMLElement): Promise<void> {
  container.innerHTML = `<div class="text-sm text-neutral-500 dark:text-neutral-400">Ładowanie sejfu kluczy...</div>`;

  const [{ keys }, { albums }] = await Promise.all([api.getVault(), api.listAlbums()]);
  const revealed = new Set<string>();

  const render = (banner = ''): void => {
    const entries = Object.entries(keys);
    container.innerHTML = `
      <div class="space-y-6">
        <div>
          <h1 class="text-xl font-semibold">Sejf kluczy szyfrujących</h1>
          <p class="text-xs text-neutral-500 dark:text-neutral-400">Klucze są zaszyfrowane Twoim hasłem administratora. Akceptowany format: Base64, Base64URL, Hex lub pełny link z #klucz.</p>
        </div>

        <div id="vault-banner" class="${banner ? '' : 'hidden'} p-3 text-sm bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg">${escHtml(banner)}</div>

        <form id="vault-add-form" class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-4 flex flex-wrap gap-2">
          <input id="vault-key-input" type="text" required placeholder="Wklej klucz albumu lub pełny link udostępniania..."
            class="flex-1 min-w-[240px] px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg font-mono" />
          <button type="submit" class="px-4 py-2 text-xs font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200 inline-flex items-center gap-1.5">
            ${icon('Plus', 'w-4 h-4')}
            Zapisz w sejfie
          </button>
        </form>

        <div class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl overflow-hidden">
          ${
            entries.length === 0
              ? `<div class="p-8 text-center text-sm text-neutral-500 dark:text-neutral-400">Sejf jest pusty.</div>`
              : `<div class="divide-y divide-neutral-200 dark:divide-neutral-800">
                  ${entries
                    .map(([hash, val]) => {
                      const matchedAlbums = albums
                        .filter((a) => a.encryptionKeyHash === hash)
                        .map((a) => a.internalName);
                      const isShown = revealed.has(hash);
                      return `
                        <div class="p-4 flex flex-wrap items-center justify-between gap-3">
                          <div class="min-w-0 flex-1 space-y-1">
                            <div class="text-xs font-medium text-neutral-800 dark:text-neutral-200">
                              ${matchedAlbums.length > 0 ? escHtml(matchedAlbums.join(', ')) : '<span class="text-neutral-400 dark:text-neutral-500">Nieprzypisany do żadnego albumu</span>'}
                            </div>
                            <div class="text-[11px] text-neutral-400 dark:text-neutral-500 font-mono truncate">SHA-256: ${escHtml(hash)}</div>
                            <div class="text-xs font-mono text-neutral-700 dark:text-neutral-300 break-all">
                              ${isShown ? escHtml(val) : '••••••••••••••••••••••••••••••••••••••••••••'}
                            </div>
                          </div>
                          <div class="flex items-center gap-1.5">
                            <button type="button" data-toggle-key="${escHtml(hash)}"
                              class="p-2 text-xs border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800" title="Pokaż / Ukryj">
                              ${icon(isShown ? 'EyeOff' : 'Eye', 'w-3.5 h-3.5')}
                            </button>
                            <button type="button" data-copy-key="${escHtml(hash)}"
                              class="px-2.5 py-2 text-xs border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800 inline-flex items-center gap-1">
                              ${icon('Copy', 'w-3.5 h-3.5')}
                              Kopiuj
                            </button>
                            <button type="button" data-del-key="${escHtml(hash)}"
                              class="p-2 text-xs border border-red-200 dark:border-red-800/70 text-red-700 dark:text-red-300 rounded-lg hover:bg-red-50 dark:hover:bg-red-950/50" title="Usuń klucz">
                              ${icon('Trash2', 'w-3.5 h-3.5')}
                            </button>
                          </div>
                        </div>
                      `;
                    })
                    .join('')}
                </div>`
          }
        </div>
      </div>
    `;
    renderIcons();

    container.querySelector<HTMLFormElement>('#vault-add-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = container.querySelector<HTMLInputElement>('#vault-key-input');
      const raw = input?.value.trim() ?? '';
      if (!raw) return;
      try {
        const res = await api.saveVaultKey(raw);
        keys[res.keyHash] = res.key;
        render(`Zapisano klucz w sejfie (hash: ${res.keyHash.slice(0, 12)}...).`);
      } catch (err) {
        render(err instanceof ApiClientError ? err.message : 'Nieprawidłowy klucz.');
      }
    });

    container.querySelectorAll<HTMLButtonElement>('[data-toggle-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const h = btn.dataset.toggleKey!;
        if (revealed.has(h)) revealed.delete(h);
        else revealed.add(h);
        render();
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-copy-key]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const h = btn.dataset.copyKey!;
        const ok = await copyToClipboard(keys[h]);
        render(ok ? 'Skopiowano klucz do schowka.' : keys[h]);
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-del-key]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const h = btn.dataset.delKey!;
        if (!confirm('Usunąć ten klucz z sejfu? Zdjęcia pozostaną zaszyfrowane na serwerze.')) return;
        try {
          await api.deleteVaultKey(h);
          delete keys[h];
          render('Usunięto klucz z sejfu.');
        } catch (err) {
          render(err instanceof ApiClientError ? err.message : 'Błąd usuwania klucza.');
        }
      });
    });
  };

  render();
}
