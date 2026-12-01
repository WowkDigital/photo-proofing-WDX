import { api, ApiClientError, type AdminAlbum, type AlbumSortMode } from '../lib/api';
import { exportSelectionsCsv } from '../lib/csv';
import { parseAndCanonicalizeKey } from '../lib/crypto';
import { copyToClipboard, escHtml, formatUtcDate } from '../lib/dom';
import { icon, renderIcons } from '../lib/icons';
import { EncryptedImagePool, observeDecryptedImages } from '../lib/imageLoader';

function generateSecurePassword(length = 14): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%&*-_';
  const all = upper + lower + digits + symbols;

  const pick = (charset: string): string => {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return charset[buf[0] % charset.length];
  };

  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  for (let i = chars.length; i < length; i++) {
    chars.push(pick(all));
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    const j = buf[0] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

export async function renderAdminAlbums(
  container: HTMLElement,
  navigate: (path: string) => void
): Promise<() => void> {
  const pool = new EncryptedImagePool();
  const observers: IntersectionObserver[] = [];

  container.innerHTML = `<div class="text-sm text-neutral-500 dark:text-neutral-400">Ładowanie albumów...</div>`;

  const [{ albums }, { keys: vaultKeys }] = await Promise.all([api.listAlbums(), api.getVault()]);
  let showSensitive = false;

  const render = (list: AdminAlbum[], statusBanner = ''): void => {
    observers.forEach((o) => o.disconnect());
    observers.length = 0;

    const sensitiveCount = list.filter((a) => a.isSensitive).length;
    const visibleList = showSensitive ? list : list.filter((a) => !a.isSensitive);

    container.innerHTML = `
      <div class="space-y-6">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 class="text-xl font-semibold">Albumy</h1>
            <p class="text-xs text-neutral-500 dark:text-neutral-400">Zarządzaj sesjami, hasłami dostępu, okładkami i eksportem wyborów.</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button id="toggle-sensitive-btn" data-testid="toggle-sensitive-btn" type="button"
              class="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border rounded-lg ${
                showSensitive
                  ? 'bg-rose-700 text-white border-rose-700 hover:bg-rose-800'
                  : 'border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'
              }">
              ${icon(showSensitive ? 'EyeOff' : 'Eye', 'w-4 h-4')}
              ${showSensitive ? `Ukryj sensitive (${sensitiveCount})` : `Pokaż sensitive (${sensitiveCount})`}
            </button>
            <button id="export-csv-btn" data-testid="export-csv-btn" type="button"
              class="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800">
              ${icon('FileSpreadsheet', 'w-4 h-4')}
              Eksportuj wybory (CSV)
            </button>
            <button id="open-create-modal" data-testid="new-album-btn" type="button"
              class="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200">
              ${icon('FolderPlus', 'w-4 h-4')}
              Nowy album
            </button>
          </div>
        </div>

        <div id="albums-banner" class="${statusBanner ? '' : 'hidden'} p-3 text-sm rounded-lg border bg-white dark:bg-neutral-900 border-neutral-200 dark:border-neutral-800">${escHtml(statusBanner)}</div>

        ${
          list.length === 0
            ? `<div class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-10 text-center text-sm text-neutral-500 dark:text-neutral-400">
                 Brak albumów. Kliknij „Nowy album”, aby utworzyć pierwszą galerię.
               </div>`
            : visibleList.length === 0
            ? `<div class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-10 text-center text-sm text-neutral-500 dark:text-neutral-400">
                 Wszystkie albumy (${sensitiveCount}) są oznaczone jako <strong>sensitive</strong> i ukryte. Kliknij „Pokaż sensitive (${sensitiveCount})”, aby je wyświetlić.
               </div>`
            : `<div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                ${visibleList
                  .map((album) => {
                    const hasKey = Boolean(album.encryptionKeyHash && vaultKeys[album.encryptionKeyHash]);
                    const coverUrl =
                      hasKey && album.coverPhotoId
                        ? `/api/v1/albums/${album.id}/photos/${album.coverPhotoId}/file?variant=thumb`
                        : null;
                    return `
                      <div data-testid="album-card" class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl overflow-hidden flex flex-col">
                        <div class="h-40 bg-neutral-100 dark:bg-neutral-800 relative flex items-center justify-center border-b border-neutral-200 dark:border-neutral-800">
                          ${
                            coverUrl
                              ? `<img data-enc-src="${escHtml(coverUrl)}" data-key-hash="${escHtml(album.encryptionKeyHash)}" alt="" class="w-full h-full object-cover opacity-0 transition-opacity" />
                                 <span data-enc-error class="hidden text-xs text-neutral-400 dark:text-neutral-500">Brak podglądu</span>`
                              : `<span class="text-neutral-400 dark:text-neutral-500 flex flex-col items-center gap-1 text-xs">
                                   ${icon('Image', 'w-6 h-6')}
                                   <span>${album.photoCount === 0 ? 'Pusty album' : 'Klucz nieznany sejfowi'}</span>
                                 </span>`
                          }
                          <div class="absolute top-2 right-2 flex items-center gap-1">
                            ${
                              album.isSensitive
                                ? `<span data-testid="sensitive-badge" class="px-2 py-0.5 text-[11px] font-medium bg-rose-100 dark:bg-rose-950/70 text-rose-800 dark:text-rose-200 rounded inline-flex items-center gap-1">${icon('EyeOff', 'w-3 h-3')} Sensitive</span>`
                                : ''
                            }
                            ${
                              album.hasPassword
                                ? `<span class="px-2 py-0.5 text-[11px] font-medium bg-neutral-900/80 text-white rounded inline-flex items-center gap-1">${icon('Lock', 'w-3 h-3')} Hasło</span>`
                                : ''
                            }
                            ${
                              album.encryptionKeyHash
                                ? `<span class="px-2 py-0.5 text-[11px] font-medium rounded inline-flex items-center gap-1 ${
                                    hasKey ? 'bg-emerald-100 dark:bg-emerald-900/70 text-emerald-800 dark:text-emerald-200' : 'bg-amber-100 dark:bg-amber-900/70 text-amber-800 dark:text-amber-200'
                                  }">${icon('KeyRound', 'w-3 h-3')} ${hasKey ? 'W sejfie' : 'Brak klucza'}</span>`
                                : ''
                            }
                          </div>
                        </div>

                        <div class="p-4 flex-1 flex flex-col justify-between gap-3">
                          <div>
                            <h2 class="font-semibold text-sm truncate" title="${escHtml(album.publicTitle)}">${escHtml(album.publicTitle)}</h2>
                            ${
                              album.internalName
                                ? `<p class="text-xs text-neutral-500 dark:text-neutral-400 line-clamp-2" title="${escHtml(album.internalName)}">Notatki: ${escHtml(album.internalName)}</p>`
                                : ''
                            }
                            <div class="mt-2 flex items-center gap-3 text-xs text-neutral-600 dark:text-neutral-400">
                              <span>Zdjęć: <strong>${album.photoCount}</strong></span>
                              <span>Wyborów: <strong>${album.selectionCount}</strong></span>
                            </div>
                            <p class="mt-1 text-[11px] text-neutral-400 dark:text-neutral-500">Slug: <code>${escHtml(album.slug)}</code> • ${escHtml(formatUtcDate(album.createdAt))}</p>
                          </div>

                          <div class="pt-3 border-t border-neutral-100 dark:border-neutral-800 flex flex-wrap items-center gap-1.5">
                            <a href="/admin/albums/${album.id}" data-nav="/admin/albums/${album.id}"
                              class="flex-1 text-center px-2.5 py-1.5 text-xs font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200">
                              Otwórz
                            </a>
                            <button type="button" data-copy-link="${album.id}"
                              class="px-2.5 py-1.5 text-xs border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800 inline-flex items-center gap-1"
                              title="Kopiuj link dla klienta">
                              ${icon('Copy', 'w-3.5 h-3.5')}
                              Link
                            </button>
                            <button type="button" data-edit-album="${album.id}"
                              class="p-1.5 text-xs border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800" title="Edytuj">
                              ${icon('Edit3', 'w-3.5 h-3.5')}
                            </button>
                            <button type="button" data-delete-album="${album.id}"
                              class="p-1.5 text-xs border border-red-200 dark:border-red-800/70 text-red-700 dark:text-red-300 rounded-lg hover:bg-red-50 dark:hover:bg-red-950/50" title="Usuń album">
                              ${icon('Trash2', 'w-3.5 h-3.5')}
                            </button>
                          </div>
                        </div>
                      </div>
                    `;
                  })
                  .join('')}
              </div>`
        }
      </div>

      <div id="album-modal" class="hidden fixed inset-0 z-50 bg-black/40 dark:bg-black/70 flex items-center justify-center p-4">
        <div class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl w-full max-w-md p-5 space-y-4">
          <div class="flex items-center justify-between">
            <h3 id="album-modal-title" class="font-semibold text-base">Album</h3>
            <button type="button" id="album-modal-close" class="p-1 text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100">${icon('X', 'w-4 h-4')}</button>
          </div>
          <div id="album-modal-error" class="hidden p-2.5 text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800/70 rounded-lg"></div>
          <form id="album-modal-form" data-testid="album-modal-form" class="space-y-3">
            <input type="hidden" name="id" value="" />
            <div>
              <label for="album-public-title" class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Tytuł publiczny (widoczny dla klienta) *</label>
              <input id="album-public-title" name="publicTitle" type="text" required class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
            </div>
            <div>
              <label for="album-internal-name" class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Notatki (tylko dla admina)</label>
              <textarea id="album-internal-name" name="internalName" rows="2" placeholder="Opcjonalne notatki robocze, np. pakiet, ustalenia..."
                class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg"></textarea>
            </div>
            <div>
              <label for="album-password" class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Hasło dostępu (opcjonalne)</label>
              <div class="flex items-center gap-2">
                <input id="album-password" name="password" type="text" placeholder="Pozostaw puste, aby nie ustawiać / nie zmieniać"
                  class="flex-1 min-w-0 px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
                <button type="button" id="generate-album-pw-btn" data-testid="generate-album-pw-btn"
                  class="px-3 py-2 text-xs font-medium border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800 inline-flex items-center gap-1.5 shrink-0"
                  title="Wygeneruj bezpieczne hasło">
                  ${icon('RefreshCw', 'w-3.5 h-3.5')}
                  Generuj
                </button>
              </div>
              <p class="mt-1 text-[11px] text-neutral-500 dark:text-neutral-400">Jeśli ustawisz hasło, klient będzie musiał je podać poza linkiem. Zmiana hasła unieważnia poprzedni dostęp.</p>
              <label id="clear-pw-wrap" class="hidden mt-1.5 flex items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400">
                <input name="clearPassword" type="checkbox" class="rounded border-neutral-300 dark:border-neutral-700" />
                Usuń istniejące hasło z tego albumu
              </label>
            </div>
            <div>
              <label for="album-sort-mode" class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Sortowanie zdjęć w albumie</label>
              <select id="album-sort-mode" name="sortMode" data-testid="album-sort-select"
                class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg">
                <option value="name_asc">Po nazwie pliku (naturalnie: 1, 2, 10...)</option>
                <option value="date_asc">Po dacie zdjęcia (od najstarszych)</option>
                <option value="date_desc">Po dacie zdjęcia (od najnowszych)</option>
              </select>
            </div>
            <div class="space-y-2">
              <label class="flex items-center gap-2 text-xs font-medium text-neutral-700 dark:text-neutral-300 cursor-pointer">
                <input id="album-sensitive" name="isSensitive" type="checkbox" data-testid="album-sensitive-checkbox" class="rounded border-neutral-300 dark:border-neutral-700" />
                <span>Oznacz jako sensitive (ukryj na liście albumów admina)</span>
              </label>
              <label class="flex items-center gap-2 text-xs font-medium text-neutral-700 dark:text-neutral-300 cursor-pointer">
                <input id="album-allow-zip" name="allowZipDownload" type="checkbox" data-testid="album-allow-zip-checkbox" class="rounded border-neutral-300 dark:border-neutral-700" />
                <span>Zezwól klientowi na pobieranie wybranych zdjęć (.zip)</span>
              </label>
            </div>
            <div class="pt-2 flex justify-end gap-2">
              <button type="button" id="album-modal-cancel" class="px-3 py-2 text-xs border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800">Anuluj</button>
              <button type="submit" data-testid="album-modal-submit" class="px-4 py-2 text-xs font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200">Zapisz</button>
            </div>
          </form>
        </div>
      </div>
    `;
    renderIcons();

    const imgsByHash = new Map<string, HTMLImageElement[]>();
    container.querySelectorAll<HTMLImageElement>('img[data-enc-src]').forEach((img) => {
      const h = img.dataset.keyHash ?? '';
      if (!imgsByHash.has(h)) imgsByHash.set(h, []);
      imgsByHash.get(h)!.push(img);
    });
    for (const [hash] of imgsByHash) {
      const rawKeyStr = vaultKeys[hash];
      if (!rawKeyStr) continue;
      void parseAndCanonicalizeKey(rawKeyStr).then((info) => {
        observers.push(observeDecryptedImages(container, pool, info));
      });
    }

    const showBanner = (msg: string): void => {
      const b = container.querySelector<HTMLDivElement>('#albums-banner');
      if (!b) return;
      b.textContent = msg;
      b.classList.remove('hidden');
    };

    container.querySelector('#toggle-sensitive-btn')?.addEventListener('click', () => {
      showSensitive = !showSensitive;
      render(list);
    });

    container.querySelector('#export-csv-btn')?.addEventListener('click', async () => {
      try {
        const { selections } = await api.listSelections();
        exportSelectionsCsv(selections);
      } catch (err) {
        showBanner(err instanceof ApiClientError ? err.message : 'Błąd eksportu CSV.');
      }
    });

    const modal = container.querySelector<HTMLDivElement>('#album-modal')!;
    const modalTitle = container.querySelector<HTMLElement>('#album-modal-title')!;
    const modalErr = container.querySelector<HTMLDivElement>('#album-modal-error')!;
    const modalForm = container.querySelector<HTMLFormElement>('#album-modal-form')!;
    const clearPwWrap = container.querySelector<HTMLElement>('#clear-pw-wrap')!;

    const openModal = (album?: AdminAlbum): void => {
      modalErr.classList.add('hidden');
      modalForm.reset();
      (modalForm.elements.namedItem('id') as HTMLInputElement).value = album ? String(album.id) : '';
      (modalForm.elements.namedItem('publicTitle') as HTMLInputElement).value = album ? album.publicTitle : '';
      (modalForm.elements.namedItem('internalName') as HTMLTextAreaElement).value = album ? album.internalName : '';
      (modalForm.elements.namedItem('isSensitive') as HTMLInputElement).checked = Boolean(album?.isSensitive);
      (modalForm.elements.namedItem('allowZipDownload') as HTMLInputElement).checked = Boolean(album?.allowZipDownload);
      (modalForm.elements.namedItem('sortMode') as HTMLSelectElement).value = album?.sortMode ?? 'name_asc';
      modalTitle.textContent = album ? 'Edytuj album' : 'Nowy album';
      clearPwWrap.classList.toggle('hidden', !album || !album.hasPassword);
      modal.classList.remove('hidden');
      window.setTimeout(() => (modalForm.elements.namedItem('publicTitle') as HTMLInputElement | null)?.focus(), 0);
    };

    const closeModal = (): void => modal.classList.add('hidden');
    container.querySelector('#open-create-modal')?.addEventListener('click', () => openModal());
    container.querySelector('#album-modal-close')?.addEventListener('click', closeModal);
    container.querySelector('#album-modal-cancel')?.addEventListener('click', closeModal);
    container.querySelector('#generate-album-pw-btn')?.addEventListener('click', () => {
      const pwInput = modalForm.elements.namedItem('password') as HTMLInputElement | null;
      const clearChk = modalForm.elements.namedItem('clearPassword') as HTMLInputElement | null;
      if (!pwInput) return;
      pwInput.value = generateSecurePassword(14);
      if (clearChk) clearChk.checked = false;
      pwInput.focus();
      pwInput.select();
    });

    modalForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      modalErr.classList.add('hidden');
      const fd = new FormData(modalForm);
      const id = String(fd.get('id') ?? '');
      const internalName = String(fd.get('internalName') ?? '').trim();
      const publicTitle = String(fd.get('publicTitle') ?? '').trim();
      const password = String(fd.get('password') ?? '');
      const clearPw = fd.get('clearPassword') === 'on';
      const isSensitive = fd.get('isSensitive') === 'on';
      const allowZipDownload = fd.get('allowZipDownload') === 'on';
      const sortMode = (String(fd.get('sortMode') ?? 'name_asc') || 'name_asc') as AlbumSortMode;

      try {
        if (id) {
          const payload: { internalName: string; publicTitle: string; password?: string | null; isSensitive: boolean; allowZipDownload: boolean; sortMode: AlbumSortMode } = {
            internalName,
            publicTitle,
            isSensitive,
            allowZipDownload,
            sortMode,
          };
          if (clearPw) payload.password = null;
          else if (password.trim() !== '') payload.password = password;

          const { album } = await api.updateAlbum(Number(id), payload);
          closeModal();
          const idx = list.findIndex((a) => a.id === album.id);
          if (idx >= 0) list[idx] = album;
          render(list, 'Zaktualizowano album.');
        } else {
          const { album } = await api.createAlbum({
            internalName,
            publicTitle,
            password: password.trim() !== '' ? password : null,
            isSensitive,
            allowZipDownload,
            sortMode,
          });
          closeModal();
          navigate(`/admin/albums/${album.id}`);
        }
      } catch (err) {
        modalErr.textContent = err instanceof ApiClientError ? err.message : 'Błąd zapisu albumu.';
        modalErr.classList.remove('hidden');
      }
    });

    container.querySelectorAll<HTMLButtonElement>('[data-edit-album]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const album = list.find((a) => a.id === Number(btn.dataset.editAlbum));
        if (album) openModal(album);
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-delete-album]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const album = list.find((a) => a.id === Number(btn.dataset.deleteAlbum));
        if (!album) return;
        if (!confirm(`Czy na pewno usunąć album "${album.publicTitle}" wraz ze wszystkimi zdjęciami i wyborami?`)) {
          return;
        }
        try {
          await api.deleteAlbum(album.id);
          const next = list.filter((a) => a.id !== album.id);
          render(next, `Usunięto album "${album.publicTitle}".`);
        } catch (err) {
          showBanner(err instanceof ApiClientError ? err.message : 'Nie udało się usunąć albumu.');
        }
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-copy-link]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const album = list.find((a) => a.id === Number(btn.dataset.copyLink));
        if (!album) return;
        if (!album.encryptionKeyHash || !vaultKeys[album.encryptionKeyHash]) {
          showBanner(`Uwaga: klucz dla albumu "${album.publicTitle}" nie znajduje się w sejfie. Otwórz album lub dodaj klucz w sejfie.`);
          return;
        }
        const url = `${window.location.origin}/album/${album.slug}#${vaultKeys[album.encryptionKeyHash]}`;
        const ok = await copyToClipboard(url);
        showBanner(ok ? `Skopiowano link do albumu "${album.publicTitle}".` : url);
      });
    });
  };

  render(albums);

  return () => {
    observers.forEach((o) => o.disconnect());
    pool.dispose();
  };
}
