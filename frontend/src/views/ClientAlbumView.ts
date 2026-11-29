import { api, apiFetchBinary, ApiClientError, type ContactLinks, type PublicAlbumResponse } from '../lib/api';
import {
  decryptMeta,
  parseAndCanonicalizeKey,
  type AlbumKeyInfo,
  type PhotoMeta,
} from '../lib/crypto';
import { copyToClipboard, escHtml } from '../lib/dom';
import { icon, iconSvg, renderIcons } from '../lib/icons';
import {
  EncryptedImagePool,
  observeDecryptedImages,
  prefetchThumbBundlesInBackground,
  prefetchThumbsInBackground,
} from '../lib/imageLoader';
import { clearDraft, loadDraft, saveDraft } from '../lib/storage';
import { downloadSelectionZip } from '../lib/zip';

interface ClientPhoto {
  id: number;
  storageName: string;
  meta: PhotoMeta;
  sortOrder: number;
  thumbUrl: string;
  fullUrl: string;
}

export async function renderClientAlbum(
  root: HTMLElement,
  slug: string
): Promise<() => void> {
  const pool = new EncryptedImagePool();
  const observers: IntersectionObserver[] = [];
  let cancelThumbPrefetch: (() => void) | null = null;
  let lightboxKeydownHandler: ((e: KeyboardEvent) => void) | null = null;

  const cleanup = (): void => {
    observers.forEach((o) => o.disconnect());
    observers.length = 0;
    if (cancelThumbPrefetch) {
      cancelThumbPrefetch();
      cancelThumbPrefetch = null;
    }
    if (lightboxKeydownHandler) {
      window.removeEventListener('keydown', lightboxKeydownHandler);
      lightboxKeydownHandler = null;
    }
    document.body.style.overflow = '';
    pool.dispose();
  };

  root.innerHTML = `<div class="max-w-3xl mx-auto p-8 text-sm text-neutral-500">Ładowanie galerii...</div>`;

  let publicInfo: PublicAlbumResponse;
  try {
    publicInfo = await api.getPublicAlbum(slug);
  } catch (err) {
    const msg = err instanceof ApiClientError ? err.message : 'Nie udało się załadować albumu.';
    root.innerHTML = `<div class="max-w-md mx-auto mt-20 p-6 bg-white border border-red-200 rounded-xl text-sm text-red-700">${escHtml(msg)}</div>`;
    return cleanup;
  }

  const renderPasswordGate = (errorMsg = ''): void => {
    root.innerHTML = `
      <div class="min-h-screen flex items-center justify-center p-4">
        <div class="w-full max-w-sm bg-white border border-neutral-200 rounded-xl p-6 space-y-4">
          <div class="flex items-center gap-3">
            <div class="p-2.5 bg-neutral-900 text-white rounded-lg">${icon('Lock', 'w-5 h-5')}</div>
            <div>
              <h1 class="text-base font-semibold">${escHtml(publicInfo.album.publicTitle)}</h1>
              <p class="text-xs text-neutral-500">Ten album jest chroniony hasłem</p>
            </div>
          </div>
          ${errorMsg ? `<div class="p-2.5 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg">${escHtml(errorMsg)}</div>` : ''}
          <form id="album-unlock-form" data-testid="album-unlock-form" class="space-y-3">
            <input id="album-pw-input" type="password" required placeholder="Wpisz hasło albumu" autocomplete="current-password"
              class="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg focus:outline-none focus:border-neutral-900" />
            <button type="submit" class="w-full py-2 text-sm font-medium bg-neutral-900 text-white rounded-lg hover:bg-neutral-800">
              Odblokuj galerię
            </button>
          </form>
        </div>
      </div>
    `;
    renderIcons();

    const pwInput = root.querySelector<HTMLInputElement>('#album-pw-input');
    pwInput?.focus();
    root.querySelector<HTMLFormElement>('#album-unlock-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api.unlockPublicAlbum(slug, pwInput?.value ?? '');
        publicInfo = await api.getPublicAlbum(slug);
        await resolveKeyAndLoad();
      } catch (err) {
        renderPasswordGate(err instanceof ApiClientError ? err.message : 'Nieprawidłowe hasło.');
      }
    });
  };

  const renderKeyGate = (errorMsg = ''): void => {
    root.innerHTML = `
      <div class="min-h-screen flex items-center justify-center p-4">
        <div class="w-full max-w-sm bg-white border border-neutral-200 rounded-xl p-6 space-y-4">
          <div class="flex items-center gap-3">
            <div class="p-2.5 bg-neutral-900 text-white rounded-lg">${icon('KeyRound', 'w-5 h-5')}</div>
            <div>
              <h1 class="text-base font-semibold">${escHtml(publicInfo.album.publicTitle)}</h1>
              <p class="text-xs text-neutral-500">Wklej klucz szyfrowania lub pełny link z #klucz</p>
            </div>
          </div>
          ${errorMsg ? `<div class="p-2.5 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg">${escHtml(errorMsg)}</div>` : ''}
          <form id="key-entry-form" data-testid="album-key-form" class="space-y-3">
            <input id="album-key-input" type="text" required placeholder="Klucz dostępu..."
              class="w-full px-3 py-2 text-sm font-mono border border-neutral-300 rounded-lg focus:outline-none focus:border-neutral-900" />
            <button type="submit" class="w-full py-2 text-sm font-medium bg-neutral-900 text-white rounded-lg hover:bg-neutral-800">
              Odszyfruj galerię
            </button>
          </form>
        </div>
      </div>
    `;
    renderIcons();

    const keyInput = root.querySelector<HTMLInputElement>('#album-key-input');
    keyInput?.focus();
    root.querySelector<HTMLFormElement>('#key-entry-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = keyInput?.value.trim() ?? '';
      try {
        const keyInfo = await parseAndCanonicalizeKey(raw);
        if (publicInfo.album.encryptionKeyHash && keyInfo.hash !== publicInfo.album.encryptionKeyHash) {
          renderKeyGate('Podany klucz nie pasuje do tego albumu. Sprawdź link od fotografa.');
          return;
        }
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${keyInfo.base64}`);
        await loadGalleryWithKey(keyInfo);
      } catch (err) {
        renderKeyGate(err instanceof Error ? err.message : 'Nieprawidłowy klucz.');
      }
    });
  };

  const loadGalleryWithKey = async (keyInfo: AlbumKeyInfo): Promise<void> => {
    let rawPhotos;
    let thumbBundles = [] as Awaited<ReturnType<typeof api.listPublicPhotos>>['thumbBundles'];
    try {
      const res = await api.listPublicPhotos(slug);
      rawPhotos = res.photos;
      thumbBundles = res.thumbBundles ?? [];
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 403) {
        renderPasswordGate();
        return;
      }
      const msg = err instanceof Error ? err.message : 'Błąd pobierania zdjęć.';
      root.innerHTML = `<div class="max-w-md mx-auto mt-20 p-6 bg-white border border-red-200 rounded-xl text-sm text-red-700">${escHtml(msg)}</div>`;
      return;
    }

    if (rawPhotos.length === 0) {
      root.innerHTML = `
        <div class="max-w-xl mx-auto mt-16 p-8 bg-white border border-neutral-200 rounded-xl text-center space-y-2">
          <div class="flex justify-center text-neutral-400">${icon('Image', 'w-8 h-8')}</div>
          <h1 class="text-lg font-semibold">${escHtml(publicInfo.album.publicTitle)}</h1>
          <p class="text-sm text-neutral-500">Ten album nie zawiera jeszcze żadnych zdjęć.</p>
          ${renderContactFooter(publicInfo.contactLinks)}
        </div>
      `;
      renderIcons();
      return;
    }

    const photos: ClientPhoto[] = [];
    for (const p of rawPhotos) {
      const meta = await decryptMeta(p.encryptedMeta, keyInfo.cryptoKey);
      const vParam = encodeURIComponent(p.storageName);
      photos.push({
        id: p.id,
        storageName: p.storageName,
        meta,
        sortOrder: p.sortOrder,
        thumbUrl: `/api/v1/public/albums/${encodeURIComponent(slug)}/photos/${p.id}/file?variant=thumb&v=${vParam}`,
        fullUrl: `/api/v1/public/albums/${encodeURIComponent(slug)}/photos/${p.id}/file?variant=full&v=${vParam}`,
      });
    }

    const buildPublicBundleUrl = (hash: string): string =>
      `/api/v1/public/albums/${encodeURIComponent(slug)}/thumb-bundles/${encodeURIComponent(hash)}`;

    if (thumbBundles.length > 0) {
      const photoIdToThumbUrl = new Map<number, string>(photos.map((p) => [p.id, p.thumbUrl]));
      pool.registerThumbBundles(thumbBundles, buildPublicBundleUrl, photoIdToThumbUrl);
    }

    photos.sort((a, b) =>
      a.meta.originalName.localeCompare(b.meta.originalName, undefined, { numeric: true, sensitivity: 'base' })
    );

    const allTags = Array.from(new Set(photos.flatMap((p) => p.meta.tags))).sort();
    const draft = loadDraft(slug);
    const validIds = new Set(photos.map((p) => p.id));
    const selectedSet = new Set<number>(draft.selectedIds.filter((id) => validIds.has(id)));
    const notesById: Record<number, string> = {};
    for (const [k, v] of Object.entries(draft.notes)) {
      const num = Number(k);
      if (validIds.has(num) && v.trim() !== '') notesById[num] = v;
    }

    let filterMode: 'all' | 'selected' = 'all';
    let activeTag: string | null = null;
    let columns = 4;
    let lightboxIndex: number | null = null;
    let isSubmitting = false;
    let submissionResult: { id: number; summaryText: string; items: ClientPhoto[] } | null = null;

    const persistDraft = (): void => {
      saveDraft(slug, {
        selectedIds: Array.from(selectedSet),
        notes: notesById,
        client: draft.client,
      });
    };

    const getVisiblePhotos = (): ClientPhoto[] => {
      return photos.filter((p) => {
        if (filterMode === 'selected' && !selectedSet.has(p.id)) return false;
        if (activeTag && !p.meta.tags.includes(activeTag)) return false;
        return true;
      });
    };

    const gridColsClass = (cols: number): string => {
      switch (cols) {
        case 2:
          return 'grid-cols-2';
        case 3:
          return 'grid-cols-2 md:grid-cols-3';
        case 5:
          return 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-5';
        case 6:
          return 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-6';
        default:
          return 'grid-cols-2 md:grid-cols-4';
      }
    };

    const isFormReady = (): { ok: boolean; missing: string[] } => {
      const missing: string[] = [];
      if (selectedSet.size === 0) missing.push('wybierz co najmniej 1 zdjęcie');
      if (draft.client.name.trim() === '') missing.push('podaj imię i nazwisko');
      const hasContact = [
        draft.client.telegram,
        draft.client.email,
        draft.client.phone,
        draft.client.instagram,
        draft.client.facebook,
      ].some((v) => v.trim() !== '');
      if (!hasContact) missing.push('podaj min. 1 formę kontaktu');
      return { ok: missing.length === 0, missing };
    };

    const renderGallery = (): void => {
      observers.forEach((o) => o.disconnect());
      observers.length = 0;
      if (cancelThumbPrefetch) {
        cancelThumbPrefetch();
        cancelThumbPrefetch = null;
      }

      const visible = getVisiblePhotos();
      const validation = isFormReady();

      root.innerHTML = `
        <div class="min-h-screen flex flex-col">
          <header class="bg-white border-b border-neutral-200 sticky top-0 z-30">
            <div class="max-w-7xl mx-auto px-4 py-3 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h1 class="text-base font-semibold">${escHtml(publicInfo.album.publicTitle)}</h1>
                <p class="text-xs text-neutral-500">Wybrano <strong id="header-sel-count">${selectedSet.size}</strong> z ${photos.length} zdjęć (zapis roboczy lokalnie)</p>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <div class="inline-flex border border-neutral-300 rounded-lg overflow-hidden bg-white">
                  <button type="button" data-filter="all" data-testid="filter-all" class="px-3 py-1.5 text-xs font-medium ${filterMode === 'all' ? 'bg-neutral-900 text-white' : 'text-neutral-700 hover:bg-neutral-100'}">
                    Wszystkie (${photos.length})
                  </button>
                  <button type="button" data-filter="selected" data-testid="filter-selected" class="px-3 py-1.5 text-xs font-medium ${filterMode === 'selected' ? 'bg-neutral-900 text-white' : 'text-neutral-700 hover:bg-neutral-100'}">
                    Wybrane (${selectedSet.size})
                  </button>
                </div>

                <div class="hidden sm:inline-flex border border-neutral-300 rounded-lg overflow-hidden bg-white">
                  ${[2, 3, 4, 5, 6]
                    .map(
                      (c) => `
                    <button type="button" data-cols="${c}" class="px-2.5 py-1.5 text-xs ${columns === c ? 'bg-neutral-900 text-white font-medium' : 'text-neutral-600 hover:bg-neutral-100'}">${c}</button>`
                    )
                    .join('')}
                </div>

                <button id="clear-all-sel-btn" type="button" class="${selectedSet.size > 0 ? '' : 'hidden'} px-2.5 py-1.5 text-xs border border-neutral-300 rounded-lg hover:bg-neutral-100">Wyczyść wybór</button>

                <a id="go-order-btn" href="#order-section" class="px-3 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-lg hover:bg-neutral-800">
                  Przejdź do wysyłki (${selectedSet.size})
                </a>
              </div>
            </div>

            ${
              allTags.length > 0
                ? `<div class="max-w-7xl mx-auto px-4 pb-2.5 flex flex-wrap items-center gap-1.5 text-xs">
                     <span class="text-neutral-400 inline-flex items-center gap-1">${icon('Tag', 'w-3 h-3')} Tagi:</span>
                     <button type="button" data-tag="" class="px-2 py-0.5 rounded border ${activeTag === null ? 'bg-neutral-900 text-white border-neutral-900' : 'border-neutral-200 hover:bg-neutral-100'}">Wszystkie</button>
                     ${allTags
                       .map(
                         (tag) => `
                       <button type="button" data-tag="${escHtml(tag)}" class="px-2 py-0.5 rounded border ${activeTag === tag ? 'bg-neutral-900 text-white border-neutral-900' : 'border-neutral-200 hover:bg-neutral-100'}">${escHtml(tag)}</button>`
                       )
                       .join('')}
                   </div>`
                : ''
            }
          </header>

          <main class="flex-1 max-w-7xl w-full mx-auto px-4 py-6 space-y-10">
            ${
              visible.length === 0
                ? `<div class="bg-white border border-neutral-200 rounded-xl p-10 text-center text-sm text-neutral-500">
                     Brak zdjęć spełniających bieżący filtr.
                   </div>`
                : `<div class="grid ${gridColsClass(columns)} gap-3">
                    ${visible
                      .map((photo, visIdx) => {
                        const isSel = selectedSet.has(photo.id);
                        const note = notesById[photo.id] ?? '';
                        const cachedThumb = pool.getCachedThumb(photo.thumbUrl);
                        return `
                          <article data-testid="client-photo-card" data-photo-id="${photo.id}" class="bg-white border ${isSel ? 'border-neutral-900 ring-2 ring-neutral-900/20' : 'border-neutral-200'} rounded-lg overflow-hidden flex flex-col">
                            <div class="aspect-square bg-neutral-100 relative group cursor-pointer" data-open-lb="${visIdx}">
                              <img data-enc-src="${escHtml(photo.thumbUrl)}" ${cachedThumb ? `src="${escHtml(cachedThumb)}" data-loaded="1"` : ''} alt="${escHtml(photo.meta.originalName)}"
                                class="w-full h-full object-contain ${cachedThumb ? '' : 'opacity-0'} transition-opacity" />
                              <span data-enc-error class="hidden text-xs text-neutral-400 absolute inset-0 flex items-center justify-center">Błąd zdjęcia</span>
                              <button type="button" data-toggle-sel="${photo.id}" data-testid="photo-select-btn" aria-label="Wybierz zdjęcie"
                                class="absolute top-2 right-2 p-1.5 rounded-full border shadow-sm ${
                                  isSel
                                    ? 'bg-neutral-900 text-white border-neutral-900'
                                    : 'bg-white/95 text-neutral-700 border-neutral-300 hover:bg-white'
                                }">
                                ${icon(isSel ? 'Check' : 'Circle', 'w-4 h-4')}
                              </button>
                            </div>
                            <div class="p-2 space-y-1.5">
                              <div class="flex items-center justify-between gap-1">
                                <span class="text-xs font-medium truncate" title="${escHtml(photo.meta.originalName)}">${escHtml(photo.meta.originalName)}</span>
                                <button type="button" data-edit-note="${photo.id}" data-testid="photo-note-btn" title="Uwaga do zdjęcia"
                                  class="${isSel ? '' : 'hidden '}p-1 rounded text-xs ${note ? 'text-amber-700 bg-amber-50' : 'text-neutral-500 hover:bg-neutral-100'}">
                                  ${icon('MessageSquare', 'w-3.5 h-3.5')}
                                </button>
                              </div>
                              <div data-testid="photo-note-preview" class="${isSel && note ? '' : 'hidden '}text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded px-1.5 py-1 truncate" title="${escHtml(note)}">${escHtml(note)}</div>
                            </div>
                          </article>
                        `;
                      })
                      .join('')}
                  </div>`
            }

            <section id="order-section" class="bg-white border border-neutral-200 rounded-xl p-6 max-w-2xl mx-auto space-y-5">
              <div>
                <h2 class="text-lg font-semibold">Wyślij swój wybór do fotografa</h2>
                <p class="text-xs text-neutral-500">Wybrano <strong id="order-sel-count">${selectedSet.size}</strong> zdjęć. Podaj imię oraz co najmniej jedną formę kontaktu.</p>
              </div>

              <div id="submit-error" class="hidden p-3 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg"></div>

              <form id="client-order-form" data-testid="order-form" class="space-y-3" novalidate>
                <div>
                  <label class="block text-xs font-medium text-neutral-700 mb-1">Imię i nazwisko *</label>
                  <input name="name" type="text" required value="${escHtml(draft.client.name)}"
                    class="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg" />
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label class="block text-xs font-medium text-neutral-700 mb-1">Telegram (preferowany)</label>
                    <input name="telegram" type="text" placeholder="@nick" value="${escHtml(draft.client.telegram)}"
                      class="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg" />
                  </div>
                  <div>
                    <label class="block text-xs font-medium text-neutral-700 mb-1">E-mail</label>
                    <input name="email" type="email" placeholder="jan@example.com" value="${escHtml(draft.client.email)}"
                      class="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg" />
                  </div>
                  <div>
                    <label class="block text-xs font-medium text-neutral-700 mb-1">Telefon</label>
                    <input name="phone" type="tel" placeholder="+48..." value="${escHtml(draft.client.phone)}"
                      class="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg" />
                  </div>
                  <div>
                    <label class="block text-xs font-medium text-neutral-700 mb-1">Instagram</label>
                    <input name="instagram" type="text" placeholder="@profil" value="${escHtml(draft.client.instagram)}"
                      class="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg" />
                  </div>
                  <div class="sm:col-span-2">
                    <label class="block text-xs font-medium text-neutral-700 mb-1">Facebook</label>
                    <input name="facebook" type="text" placeholder="Imię / link do profilu" value="${escHtml(draft.client.facebook)}"
                      class="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg" />
                  </div>
                </div>
                <div>
                  <label class="block text-xs font-medium text-neutral-700 mb-1">Ogólne uwagi do sesji</label>
                  <textarea name="notes" rows="3" placeholder="Dodatkowe wskazówki dla fotografa..."
                    class="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg">${escHtml(draft.client.notes)}</textarea>
                </div>

                <div id="validation-hint" class="${validation.ok ? 'hidden' : ''} text-xs text-neutral-600 bg-neutral-50 border border-neutral-200 rounded-lg p-2.5">
                  Aby wysłać: ${escHtml(validation.missing.join(', '))}.
                </div>

                <button id="order-submit-btn" data-testid="order-submit" type="submit" ${!validation.ok || isSubmitting ? 'disabled' : ''}
                  class="w-full py-2.5 px-4 text-sm font-medium bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 disabled:opacity-40 inline-flex items-center justify-center gap-2">
                  ${icon('Send', 'w-4 h-4')}
                  <span id="order-submit-label">${isSubmitting ? 'Wysyłanie...' : `Wyślij wybór (${selectedSet.size})`}</span>
                </button>
              </form>
            </section>

            ${renderContactFooter(publicInfo.contactLinks)}
          </main>
        </div>

        <div id="note-modal" class="hidden fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div class="bg-white border border-neutral-200 rounded-xl w-full max-w-md p-5 space-y-3">
            <div class="flex items-center justify-between">
              <h3 id="note-modal-title" class="text-sm font-semibold">Uwaga do zdjęcia</h3>
              <button type="button" id="note-modal-close" class="p-1 text-neutral-500">${icon('X', 'w-4 h-4')}</button>
            </div>
            <textarea id="note-modal-input" rows="3" placeholder="np. Proszę o usunięcie elementu w tle lub wersję czarno-białą..."
              class="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg"></textarea>
            <div class="flex justify-end gap-2">
              <button type="button" id="note-modal-cancel" class="px-3 py-1.5 text-xs border border-neutral-300 rounded-lg">Anuluj</button>
              <button type="button" id="note-modal-save" data-testid="note-modal-save" class="px-4 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-lg">Zapisz uwagę</button>
            </div>
          </div>
        </div>

        <div id="lightbox-modal" data-testid="lightbox-modal" class="hidden fixed inset-0 z-50 bg-black/95 text-white flex flex-col">
          <div class="px-4 py-3 flex items-center justify-between border-b border-white/10">
            <div class="text-xs sm:text-sm">
              <span id="lb-counter" data-testid="lightbox-counter" class="text-neutral-400 mr-2"></span>
              <span id="lb-filename" data-testid="lightbox-filename" class="font-medium"></span>
            </div>
            <div class="flex items-center gap-2">
              <button type="button" id="lb-select-btn" data-testid="lightbox-select-btn" class="px-3 py-1.5 text-xs font-medium rounded-lg border border-white/30 hover:bg-white/10 inline-flex items-center gap-1.5"></button>
              <button type="button" id="lb-close-btn" data-testid="lightbox-close" class="p-1.5 rounded-lg hover:bg-white/10">${icon('X', 'w-5 h-5')}</button>
            </div>
          </div>
          <div id="lb-stage" class="flex-1 relative flex items-center justify-center p-4 overflow-hidden select-none">
            <button type="button" id="lb-prev-btn" data-testid="lightbox-prev" class="absolute left-3 p-2 rounded-full bg-black/50 hover:bg-black/80">${icon('ChevronLeft', 'w-6 h-6')}</button>
            <div id="lb-loader" class="text-xs text-neutral-400">Deszyfrowanie pełnego zdjęcia...</div>
            <img id="lb-img" data-testid="lightbox-img" alt="" class="hidden max-h-full max-w-full object-contain" />
            <button type="button" id="lb-next-btn" data-testid="lightbox-next" class="absolute right-3 p-2 rounded-full bg-black/50 hover:bg-black/80">${icon('ChevronRight', 'w-6 h-6')}</button>
          </div>
          <div id="lb-note-bar" class="px-4 py-3 border-t border-white/10 flex flex-wrap items-center justify-center gap-2 bg-black/60">
            <input id="lb-note-input" data-testid="lightbox-note-input" type="text" placeholder="Wskazówka do retuszu dla tego zdjęcia..."
              class="w-full max-w-md px-3 py-1.5 text-xs bg-neutral-900 border border-white/20 rounded-lg text-white" />
          </div>
        </div>

        ${
          submissionResult
            ? `<div id="result-modal" data-testid="result-modal" class="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
                 <div class="bg-white border border-neutral-200 rounded-xl w-full max-w-lg p-6 space-y-4">
                   <div class="flex items-center justify-between">
                     <h3 class="text-base font-semibold inline-flex items-center gap-2">${icon('CheckCircle2', 'w-5 h-5 text-emerald-600')} Wybór został wysłany!</h3>
                     <button type="button" id="res-close-btn" class="p-1 text-neutral-500">${icon('X', 'w-4 h-4')}</button>
                   </div>
                   <p class="text-xs text-neutral-600">Numer zgłoszenia: <strong>#${submissionResult.id}</strong>. Zapisano ${submissionResult.items.length} zdjęć.</p>
                   <textarea readonly rows="6" class="w-full p-2.5 text-xs font-mono border border-neutral-200 rounded-lg bg-neutral-50">${escHtml(submissionResult.summaryText)}</textarea>
                   <div id="zip-status" class="hidden text-xs text-neutral-600"></div>
                   <div class="flex flex-wrap gap-2">
                     <button type="button" id="res-copy-btn" class="px-3 py-2 text-xs border border-neutral-300 rounded-lg hover:bg-neutral-100 inline-flex items-center gap-1.5">
                       ${icon('Copy', 'w-3.5 h-3.5')} Kopiuj podsumowanie
                     </button>
                     <button type="button" id="res-zip-btn" data-testid="result-zip-btn" class="px-3 py-2 text-xs font-medium bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 inline-flex items-center gap-1.5">
                       ${icon('Download', 'w-3.5 h-3.5')} Pobierz wybrane (.zip)
                     </button>
                     <button type="button" id="res-clear-draft-btn" class="px-3 py-2 text-xs border border-neutral-300 rounded-lg hover:bg-neutral-100">
                       Wyczyść wybór roboczy
                     </button>
                   </div>
                 </div>
               </div>`
            : ''
        }
      `;
      renderIcons();

      observers.push(observeDecryptedImages(root, pool, keyInfo));
      if (thumbBundles.length > 0) {
        cancelThumbPrefetch = prefetchThumbBundlesInBackground(
          thumbBundles.map((b) => buildPublicBundleUrl(b.hash)),
          pool,
          keyInfo,
          2
        );
      } else {
        cancelThumbPrefetch = prefetchThumbsInBackground(
          visible.map((p) => p.thumbUrl),
          pool,
          keyInfo,
          3
        );
      }
      bindGalleryEvents(visible);
    };

    const syncCardUi = (photoId: number): void => {
      const card = root.querySelector<HTMLElement>(`article[data-photo-id="${photoId}"]`);
      if (!card) return;
      const isSel = selectedSet.has(photoId);
      const note = notesById[photoId] ?? '';

      card.classList.toggle('border-neutral-900', isSel);
      card.classList.toggle('ring-2', isSel);
      card.classList.toggle('ring-neutral-900/20', isSel);
      card.classList.toggle('border-neutral-200', !isSel);

      const selBtn = card.querySelector<HTMLButtonElement>('[data-toggle-sel]');
      if (selBtn) {
        selBtn.className = `absolute top-2 right-2 p-1.5 rounded-full border shadow-sm ${
          isSel
            ? 'bg-neutral-900 text-white border-neutral-900'
            : 'bg-white/95 text-neutral-700 border-neutral-300 hover:bg-white'
        }`;
        selBtn.replaceChildren(iconSvg(isSel ? 'Check' : 'Circle', 'w-4 h-4'));
      }

      const noteBtn = card.querySelector<HTMLButtonElement>('[data-edit-note]');
      if (noteBtn) {
        noteBtn.className = `${isSel ? '' : 'hidden '}p-1 rounded text-xs ${
          note ? 'text-amber-700 bg-amber-50' : 'text-neutral-500 hover:bg-neutral-100'
        }`;
      }

      const notePreview = card.querySelector<HTMLElement>('[data-testid="photo-note-preview"]');
      if (notePreview) {
        notePreview.classList.toggle('hidden', !isSel || !note);
        notePreview.textContent = note;
        notePreview.title = note;
      }
    };

    const syncSelectionUi = (photoIds?: number[]): void => {
      const headerCount = root.querySelector<HTMLElement>('#header-sel-count');
      if (headerCount) headerCount.textContent = String(selectedSet.size);

      const filterSelBtn = root.querySelector<HTMLElement>('[data-testid="filter-selected"]');
      if (filterSelBtn) filterSelBtn.textContent = `Wybrane (${selectedSet.size})`;

      const clearBtn = root.querySelector<HTMLElement>('#clear-all-sel-btn');
      if (clearBtn) clearBtn.classList.toggle('hidden', selectedSet.size === 0);

      const goOrderBtn = root.querySelector<HTMLElement>('#go-order-btn');
      if (goOrderBtn) goOrderBtn.textContent = `Przejdź do wysyłki (${selectedSet.size})`;

      const orderCount = root.querySelector<HTMLElement>('#order-sel-count');
      if (orderCount) orderCount.textContent = String(selectedSet.size);

      const submitLabel = root.querySelector<HTMLElement>('#order-submit-label');
      if (submitLabel && !isSubmitting) submitLabel.textContent = `Wyślij wybór (${selectedSet.size})`;

      const submitBtn = root.querySelector<HTMLButtonElement>('#order-submit-btn');
      const valHint = root.querySelector<HTMLElement>('#validation-hint');
      const check = isFormReady();
      if (submitBtn) submitBtn.disabled = !check.ok || isSubmitting;
      if (valHint) {
        valHint.classList.toggle('hidden', check.ok);
        if (!check.ok) valHint.textContent = `Aby wysłać: ${check.missing.join(', ')}.`;
      }

      if (photoIds) {
        for (const id of photoIds) syncCardUi(id);
      }
    };

    const bindGalleryEvents = (visible: ClientPhoto[]): void => {
      root.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          filterMode = btn.dataset.filter as 'all' | 'selected';
          renderGallery();
        });
      });

      root.querySelectorAll<HTMLButtonElement>('[data-cols]').forEach((btn) => {
        btn.addEventListener('click', () => {
          columns = Number(btn.dataset.cols) || 4;
          renderGallery();
        });
      });

      root.querySelectorAll<HTMLButtonElement>('[data-tag]').forEach((btn) => {
        btn.addEventListener('click', () => {
          activeTag = btn.dataset.tag || null;
          renderGallery();
        });
      });

      root.querySelector('#clear-all-sel-btn')?.addEventListener('click', () => {
        if (!confirm('Odznaczyć wszystkie wybrane zdjęcia?')) return;
        selectedSet.clear();
        for (const k of Object.keys(notesById)) delete notesById[Number(k)];
        persistDraft();
        renderGallery();
      });

      root.querySelectorAll<HTMLButtonElement>('[data-toggle-sel]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = Number(btn.dataset.toggleSel);
          if (selectedSet.has(id)) selectedSet.delete(id);
          else selectedSet.add(id);
          persistDraft();
          if (filterMode === 'selected') {
            renderGallery();
          } else {
            syncSelectionUi([id]);
          }
        });
      });

      const noteModal = root.querySelector<HTMLDivElement>('#note-modal')!;
      const noteInput = root.querySelector<HTMLTextAreaElement>('#note-modal-input')!;
      const noteTitle = root.querySelector<HTMLElement>('#note-modal-title')!;
      let editingPhotoId: number | null = null;

      root.querySelectorAll<HTMLButtonElement>('[data-edit-note]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = Number(btn.dataset.editNote);
          const photo = photos.find((p) => p.id === id);
          if (!photo) return;
          editingPhotoId = id;
          noteTitle.textContent = `Uwaga do: ${photo.meta.originalName}`;
          noteInput.value = notesById[id] ?? '';
          noteModal.classList.remove('hidden');
          noteInput.focus();
        });
      });

      const closeNoteModal = (): void => {
        noteModal.classList.add('hidden');
        editingPhotoId = null;
      };
      root.querySelector('#note-modal-close')?.addEventListener('click', closeNoteModal);
      root.querySelector('#note-modal-cancel')?.addEventListener('click', closeNoteModal);
      root.querySelector('#note-modal-save')?.addEventListener('click', () => {
        if (editingPhotoId === null) return;
        const targetId = editingPhotoId;
        const val = noteInput.value.trim();
        if (val) notesById[targetId] = val;
        else delete notesById[targetId];
        persistDraft();
        closeNoteModal();
        syncSelectionUi([targetId]);
      });

      // Lightbox
      const lbModal = root.querySelector<HTMLDivElement>('#lightbox-modal')!;
      const lbImg = root.querySelector<HTMLImageElement>('#lb-img')!;
      const lbLoader = root.querySelector<HTMLElement>('#lb-loader')!;
      const lbCounter = root.querySelector<HTMLElement>('#lb-counter')!;
      const lbFilename = root.querySelector<HTMLElement>('#lb-filename')!;
      const lbSelectBtn = root.querySelector<HTMLButtonElement>('#lb-select-btn')!;
      const lbNoteInput = root.querySelector<HTMLInputElement>('#lb-note-input')!;
      const lbNoteBar = root.querySelector<HTMLElement>('#lb-note-bar')!;

      const updateLbControls = (photo: ClientPhoto, idx: number): void => {
        lbCounter.textContent = `${idx + 1} / ${visible.length}`;
        lbFilename.textContent = photo.meta.originalName;
        const isSel = selectedSet.has(photo.id);
        const span = document.createElement('span');
        span.textContent = isSel ? 'Wybrane' : 'Wybierz';
        lbSelectBtn.replaceChildren(iconSvg(isSel ? 'Check' : 'Circle', 'w-4 h-4'), span);
        lbNoteBar.classList.toggle('hidden', !isSel);
        lbNoteInput.value = notesById[photo.id] ?? '';
      };

      const showLightboxAt = async (idx: number): Promise<void> => {
        if (visible.length === 0) return;
        lightboxIndex = (idx + visible.length) % visible.length;
        const photo = visible[lightboxIndex];

        lbModal.classList.remove('hidden');
        document.body.style.overflow = 'hidden';
        updateLbControls(photo, lightboxIndex);

        const targetIndex = lightboxIndex;
        const len = visible.length;
        const lookaheadIndices: number[] = [];
        for (const offset of [1, 2, -1, 3, -2]) {
          const candidate = (targetIndex + offset + len) % len;
          if (candidate !== targetIndex && !lookaheadIndices.includes(candidate)) {
            lookaheadIndices.push(candidate);
          }
        }

        const protectedUrls = new Set<string>([photo.fullUrl]);
        for (const lIdx of lookaheadIndices.slice(0, 3)) {
          protectedUrls.add(visible[lIdx].fullUrl);
        }

        // Fire lookahead decryption + bitmap decode immediately in background
        for (const lIdx of lookaheadIndices) {
          void pool.preloadFull(visible[lIdx].fullUrl, keyInfo, protectedUrls).catch(() => {});
        }

        const cachedFull = pool.getCachedFull(photo.fullUrl);
        if (cachedFull) {
          lbImg.onload = null;
          lbImg.src = cachedFull;
          lbImg.classList.remove('hidden', 'opacity-60');
          lbLoader.classList.add('hidden');
          return;
        }

        const cachedThumb = pool.getCachedThumb(photo.thumbUrl);
        if (cachedThumb) {
          lbImg.onload = null;
          lbImg.src = cachedThumb;
          lbImg.classList.remove('hidden');
          lbImg.classList.add('opacity-60');
        } else {
          lbImg.classList.add('hidden');
        }
        lbLoader.textContent = 'Deszyfrowanie pełnego zdjęcia...';
        lbLoader.classList.remove('hidden');

        try {
          const url = await pool.loadFull(photo.fullUrl, keyInfo, protectedUrls);
          if (lightboxIndex !== targetIndex) return;

          const pre = new Image();
          pre.src = url;
          await pre.decode().catch(() => {});
          if (lightboxIndex !== targetIndex) return;

          lbImg.onload = null;
          lbImg.src = url;
          lbImg.classList.remove('hidden', 'opacity-60');
          lbLoader.classList.add('hidden');
        } catch {
          if (lightboxIndex !== targetIndex) return;
          lbLoader.textContent = 'Nie udało się odszyfrować zdjęcia.';
        }
      };

      const closeLightbox = (): void => {
        const lastPhotoId = lightboxIndex !== null ? visible[lightboxIndex]?.id ?? null : null;
        lightboxIndex = null;
        lbModal.classList.add('hidden');
        lbImg.src = '';
        lbImg.classList.remove('opacity-60');
        document.body.style.overflow = '';
        pool.clearFull();

        if (filterMode === 'selected') {
          renderGallery();
        } else {
          syncSelectionUi(visible.map((p) => p.id));
        }

        if (lastPhotoId !== null) {
          const card = root.querySelector<HTMLElement>(`article[data-photo-id="${lastPhotoId}"]`);
          card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      };

      root.querySelectorAll<HTMLElement>('[data-open-lb]').forEach((el) => {
        el.addEventListener('click', () => void showLightboxAt(Number(el.dataset.openLb)));
      });

      root.querySelector('#lb-close-btn')?.addEventListener('click', closeLightbox);
      root.querySelector('#lb-prev-btn')?.addEventListener('click', () => {
        if (lightboxIndex !== null) void showLightboxAt(lightboxIndex - 1);
      });
      root.querySelector('#lb-next-btn')?.addEventListener('click', () => {
        if (lightboxIndex !== null) void showLightboxAt(lightboxIndex + 1);
      });

      lbSelectBtn.addEventListener('click', () => {
        if (lightboxIndex === null) return;
        const photo = visible[lightboxIndex];
        if (selectedSet.has(photo.id)) selectedSet.delete(photo.id);
        else selectedSet.add(photo.id);
        persistDraft();
        updateLbControls(photo, lightboxIndex);
      });

      lbNoteInput.addEventListener('input', () => {
        if (lightboxIndex === null) return;
        const photo = visible[lightboxIndex];
        const v = lbNoteInput.value.trim();
        if (v) notesById[photo.id] = v;
        else delete notesById[photo.id];
        persistDraft();
      });

      let touchStartX = 0;
      const lbStage = root.querySelector<HTMLElement>('#lb-stage');
      lbStage?.addEventListener('touchstart', (e) => {
        touchStartX = e.changedTouches[0]?.screenX ?? 0;
      }, { passive: true });
      lbStage?.addEventListener('touchend', (e) => {
        if (lightboxIndex === null) return;
        const diff = (e.changedTouches[0]?.screenX ?? 0) - touchStartX;
        if (diff > 50) void showLightboxAt(lightboxIndex - 1);
        else if (diff < -50) void showLightboxAt(lightboxIndex + 1);
      }, { passive: true });

      if (lightboxKeydownHandler) window.removeEventListener('keydown', lightboxKeydownHandler);
      lightboxKeydownHandler = (e: KeyboardEvent) => {
        if (lightboxIndex === null) return;
        if (document.activeElement === lbNoteInput && e.key !== 'Escape') return;
        if (e.key === 'Escape') closeLightbox();
        else if (e.key === 'ArrowRight') void showLightboxAt(lightboxIndex + 1);
        else if (e.key === 'ArrowLeft') void showLightboxAt(lightboxIndex - 1);
        else if (e.key === ' ') {
          e.preventDefault();
          lbSelectBtn.click();
        }
      };
      window.addEventListener('keydown', lightboxKeydownHandler);

      // Order form live persistence & validation
      const orderForm = root.querySelector<HTMLFormElement>('#client-order-form')!;
      const submitBtn = root.querySelector<HTMLButtonElement>('#order-submit-btn')!;
      const valHint = root.querySelector<HTMLElement>('#validation-hint')!;
      const errBox = root.querySelector<HTMLElement>('#submit-error')!;

      const syncFormInputs = (): void => {
        const fd = new FormData(orderForm);
        draft.client.name = String(fd.get('name') ?? '');
        draft.client.telegram = String(fd.get('telegram') ?? '');
        draft.client.email = String(fd.get('email') ?? '');
        draft.client.phone = String(fd.get('phone') ?? '');
        draft.client.instagram = String(fd.get('instagram') ?? '');
        draft.client.facebook = String(fd.get('facebook') ?? '');
        draft.client.notes = String(fd.get('notes') ?? '');
        persistDraft();

        const check = isFormReady();
        submitBtn.disabled = !check.ok || isSubmitting;
        valHint.classList.toggle('hidden', check.ok);
        if (!check.ok) valHint.textContent = `Aby wysłać: ${check.missing.join(', ')}.`;
      };

      orderForm.addEventListener('input', syncFormInputs);
      orderForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (isSubmitting) return;
        syncFormInputs();
        errBox.classList.add('hidden');

        const email = draft.client.email.trim();
        if (email !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          errBox.textContent = 'Podany adres e-mail ma nieprawidłowy format.';
          errBox.classList.remove('hidden');
          return;
        }

        const chosenPhotos = photos.filter((p) => selectedSet.has(p.id));
        if (chosenPhotos.length === 0) return;

        isSubmitting = true;
        submitBtn.disabled = true;

        try {
          const res = await api.submitPublicSelection(slug, {
            client: { ...draft.client },
            items: chosenPhotos.map((p) => ({
              photoId: p.id,
              originalName: p.meta.originalName,
              note: (notesById[p.id] ?? '').trim(),
            })),
          });

          const summaryLines = [
            `Album: ${publicInfo.album.publicTitle}`,
            `Zgłoszenie #${res.selection.id}`,
            `Klient: ${draft.client.name}`,
            `Wybrane zdjęcia (${chosenPhotos.length}):`,
            ...chosenPhotos.map((p) => {
              const n = (notesById[p.id] ?? '').trim();
              return n ? `- ${p.meta.originalName} [${n}]` : `- ${p.meta.originalName}`;
            }),
          ];

          submissionResult = {
            id: res.selection.id,
            summaryText: summaryLines.join('\n'),
            items: chosenPhotos,
          };
          isSubmitting = false;
          renderGallery();
        } catch (err) {
          isSubmitting = false;
          submitBtn.disabled = false;
          errBox.textContent = err instanceof ApiClientError ? err.message : 'Błąd wysyłania wyboru.';
          errBox.classList.remove('hidden');
        }
      });

      if (submissionResult) {
        const resData = submissionResult;
        root.querySelector('#res-close-btn')?.addEventListener('click', () => {
          submissionResult = null;
          renderGallery();
        });
        root.querySelector('#res-copy-btn')?.addEventListener('click', async () => {
          await copyToClipboard(resData.summaryText);
        });
        root.querySelector('#res-clear-draft-btn')?.addEventListener('click', () => {
          clearDraft(slug);
          selectedSet.clear();
          for (const k of Object.keys(notesById)) delete notesById[Number(k)];
          submissionResult = null;
          renderGallery();
        });
        root.querySelector('#res-zip-btn')?.addEventListener('click', async (ev) => {
          const btn = ev.currentTarget as HTMLButtonElement;
          const statusEl = root.querySelector<HTMLElement>('#zip-status')!;
          btn.disabled = true;
          statusEl.classList.remove('hidden');
          statusEl.textContent = 'Przygotowywanie archiwum ZIP...';
          const out = await downloadSelectionZip(
            resData.items.map((p) => ({
              id: p.id,
              originalName: p.meta.originalName,
              storageName: p.storageName,
            })),
            (photoId) =>
              apiFetchBinary(`/api/v1/public/albums/${encodeURIComponent(slug)}/photos/${photoId}/file?variant=full`),
            keyInfo.cryptoKey,
            `wybor_${slug}.zip`,
            (done, total) => {
              statusEl.textContent = `Pakowanie ${done} / ${total}...`;
            }
          );
          btn.disabled = false;
          statusEl.textContent =
            out.failed.length === 0
              ? `Pobrano archiwum ZIP (${out.added} zdjęć).`
              : `Pobrano ${out.added} zdjęć, nie udało się pobrać: ${out.failed.join(', ')}.`;
        });
      }
    };

    renderGallery();
  };

  const resolveKeyAndLoad = async (): Promise<void> => {
    if (publicInfo.album.requiresPassword && !publicInfo.album.isUnlocked) {
      renderPasswordGate();
      return;
    }

    const hashKey = window.location.hash.replace(/^#/, '').trim();
    if (!hashKey) {
      renderKeyGate();
      return;
    }

    try {
      const keyInfo = await parseAndCanonicalizeKey(hashKey);
      if (publicInfo.album.encryptionKeyHash && keyInfo.hash !== publicInfo.album.encryptionKeyHash) {
        renderKeyGate('Klucz w linku nie pasuje do tego albumu.');
        return;
      }
      await loadGalleryWithKey(keyInfo);
    } catch {
      renderKeyGate('Klucz w linku jest nieprawidłowy.');
    }
  };

  await resolveKeyAndLoad();
  return cleanup;
}

function renderContactFooter(links: ContactLinks): string {
  const candidates: Array<[string, string | null]> = [
    ['Telegram', links.telegram],
    ['WhatsApp', links.whatsapp],
    ['Instagram', links.instagram],
    ['Facebook', links.facebook],
    ['Signal', links.signal],
  ];
  const entries = candidates.filter((pair): pair is [string, string] => pair[1] !== null);

  if (entries.length === 0) return '';

  return `
    <footer class="pt-6 border-t border-neutral-200 flex flex-wrap items-center justify-center gap-3 text-xs text-neutral-600">
      <span>Kontakt z fotografem:</span>
      ${entries
        .map(
          ([label, href]) => `
        <a href="${escHtml(href)}" target="_blank" rel="noopener noreferrer"
          class="px-3 py-1.5 bg-white border border-neutral-300 rounded-lg hover:bg-neutral-100 inline-flex items-center gap-1">
          <span>${escHtml(label)}</span>
          ${icon('ExternalLink', 'w-3 h-3')}
        </a>`
        )
        .join('')}
    </footer>
  `;
}
