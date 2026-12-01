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
import { sortPhotos } from '../lib/sort';
import { themeToggleButtonHtml } from '../lib/theme';
import { downloadSelectionZip } from '../lib/zip';

interface ClientPhoto {
  id: number;
  storageName: string;
  takenAt: string | null;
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

  root.innerHTML = `<div class="max-w-3xl mx-auto p-8 text-sm text-neutral-500 dark:text-neutral-400">Ładowanie galerii...</div>`;

  let publicInfo: PublicAlbumResponse;
  try {
    publicInfo = await api.getPublicAlbum(slug);
  } catch (err) {
    const msg = err instanceof ApiClientError ? err.message : 'Nie udało się załadować albumu.';
    root.innerHTML = `
      <div class="flex-1 flex items-center justify-center p-4 relative">
        <div class="absolute top-4 right-4">
          ${themeToggleButtonHtml()}
        </div>
        <div class="w-full max-w-md bg-white dark:bg-neutral-900 border border-red-200 dark:border-red-800/70 rounded-xl p-6 space-y-4 text-center">
          <div class="flex justify-center text-red-600 dark:text-red-400">${icon('AlertCircle', 'w-7 h-7')}</div>
          <p class="text-sm text-red-700 dark:text-red-300">${escHtml(msg)}</p>
          <a href="/" data-nav="/" class="inline-flex items-center justify-center px-4 py-2 text-xs font-medium border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800">
            ← Wróć na stronę główną
          </a>
        </div>
      </div>
    `;
    renderIcons();
    return cleanup;
  }

  const renderPasswordGate = (errorMsg = ''): void => {
    root.innerHTML = `
      <div class="min-h-screen flex items-center justify-center p-4 relative">
        <div class="absolute top-4 right-4">
          ${themeToggleButtonHtml()}
        </div>
        <div class="w-full max-w-sm bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-6 space-y-4">
          <div class="flex items-center gap-3">
            <div class="p-2.5 bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg">${icon('Lock', 'w-5 h-5')}</div>
            <div>
              <h1 class="text-base font-semibold">${escHtml(publicInfo.album.publicTitle)}</h1>
              <p class="text-xs text-neutral-500 dark:text-neutral-400">Ten album jest chroniony hasłem</p>
            </div>
          </div>
          ${errorMsg ? `<div class="p-2.5 text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800/70 rounded-lg">${escHtml(errorMsg)}</div>` : ''}
          <form id="album-unlock-form" data-testid="album-unlock-form" class="space-y-3">
            <input id="album-pw-input" type="password" required placeholder="Wpisz hasło albumu" autocomplete="current-password"
              class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg focus:outline-none focus:border-neutral-900 dark:focus:border-neutral-400" />
            <button type="submit" class="w-full py-2 text-sm font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200">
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
      <div class="min-h-screen flex items-center justify-center p-4 relative">
        <div class="absolute top-4 right-4">
          ${themeToggleButtonHtml()}
        </div>
        <div class="w-full max-w-sm bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-6 space-y-4">
          <div class="flex items-center gap-3">
            <div class="p-2.5 bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg">${icon('KeyRound', 'w-5 h-5')}</div>
            <div>
              <h1 class="text-base font-semibold">${escHtml(publicInfo.album.publicTitle)}</h1>
              <p class="text-xs text-neutral-500 dark:text-neutral-400">Wklej klucz szyfrowania lub pełny link z #klucz</p>
            </div>
          </div>
          ${errorMsg ? `<div class="p-2.5 text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800/70 rounded-lg">${escHtml(errorMsg)}</div>` : ''}
          <form id="key-entry-form" data-testid="album-key-form" class="space-y-3">
            <input id="album-key-input" type="text" required placeholder="Klucz dostępu..."
              class="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg focus:outline-none focus:border-neutral-900 dark:focus:border-neutral-400" />
            <button type="submit" class="w-full py-2 text-sm font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200">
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
      root.innerHTML = `<div class="max-w-md mx-auto mt-20 p-6 bg-white dark:bg-neutral-900 border border-red-200 dark:border-red-800/70 rounded-xl text-sm text-red-700 dark:text-red-300">${escHtml(msg)}</div>`;
      return;
    }

    if (rawPhotos.length === 0) {
      root.innerHTML = `
        <div class="max-w-xl mx-auto mt-16 p-8 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl text-center space-y-2 relative">
          <div class="absolute top-4 right-4">
            ${themeToggleButtonHtml()}
          </div>
          <div class="flex justify-center text-neutral-400 dark:text-neutral-500">${icon('Image', 'w-8 h-8')}</div>
          <h1 class="text-lg font-semibold">${escHtml(publicInfo.album.publicTitle)}</h1>
          <p class="text-sm text-neutral-500 dark:text-neutral-400">Ten album nie zawiera jeszcze żadnych zdjęć.</p>
          ${renderContactFooter(publicInfo.contactLinks)}
        </div>
      `;
      renderIcons();
      return;
    }

    const photos: ClientPhoto[] = [];
    for (const p of rawPhotos) {
      const meta = await decryptMeta(p.encryptedMeta, keyInfo.cryptoKey);
      if (meta.hidden) {
        continue;
      }
      const vParam = encodeURIComponent(p.storageName);
      photos.push({
        id: p.id,
        storageName: p.storageName,
        takenAt: p.takenAt,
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

    const sortedPhotos = sortPhotos(photos, publicInfo.album.sortMode ?? 'name_asc');
    photos.length = 0;
    photos.push(...sortedPhotos);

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
    const savedCols = Number(localStorage.getItem('proofing_gallery_cols'));
    let columns = savedCols >= 1 && savedCols <= 6 ? savedCols : window.innerWidth < 640 ? 2 : 4;
    let showLayoutHint = localStorage.getItem('proofing_cols_hint_seen') !== '1';
    let showFilenames = false;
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
        case 1:
          return 'grid-cols-1 sm:grid-cols-2';
        case 2:
          return 'grid-cols-2';
        case 3:
          return 'grid-cols-3';
        case 5:
          return 'grid-cols-4 lg:grid-cols-5';
        case 6:
          return 'grid-cols-4 lg:grid-cols-6';
        default:
          return 'grid-cols-4';
      }
    };

    const isFormReady = (): {
      ok: boolean;
      missing: string[];
      missingPhoto: boolean;
      missingName: boolean;
      missingContact: boolean;
      invalidEmail: boolean;
    } => {
      const missing: string[] = [];
      const missingPhoto = selectedSet.size === 0;
      const missingName = draft.client.name.trim() === '';
      const hasContact = [
        draft.client.telegram,
        draft.client.email,
        draft.client.phone,
        draft.client.instagram,
        draft.client.facebook,
      ].some((v) => v.trim() !== '');
      const missingContact = !hasContact;
      const emailTrimmed = draft.client.email.trim();
      const invalidEmail = emailTrimmed !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailTrimmed);

      if (missingPhoto) missing.push('wybierz co najmniej 1 zdjęcie');
      if (missingName) missing.push('podaj imię i nazwisko');
      if (missingContact) missing.push('podaj min. 1 formę kontaktu');
      if (invalidEmail) missing.push('popraw format adresu e-mail');

      return {
        ok: missing.length === 0,
        missing,
        missingPhoto,
        missingName,
        missingContact,
        invalidEmail,
      };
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
          <header class="bg-white dark:bg-neutral-900 border-b border-neutral-200 dark:border-neutral-800 sticky top-0 z-30">
            <div class="max-w-7xl mx-auto px-4 py-3 flex flex-wrap items-center justify-between gap-3">
              <div class="flex items-center gap-2.5 min-w-0">
                <h1 class="text-base font-semibold truncate">${escHtml(publicInfo.album.publicTitle)}</h1>
                <span class="text-neutral-300 dark:text-neutral-700 select-none">|</span>
                <span class="text-xs font-mono text-neutral-500 dark:text-neutral-400 shrink-0">${photos.length} zdjęć</span>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <div class="inline-flex border border-neutral-300 dark:border-neutral-700 rounded-lg overflow-hidden bg-white dark:bg-neutral-950">
                  <button type="button" data-filter="all" data-testid="filter-all" class="px-3 py-1.5 text-xs font-medium ${filterMode === 'all' ? 'bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900' : 'text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'}">
                    Wszystkie (${photos.length})
                  </button>
                  <button type="button" data-filter="selected" data-testid="filter-selected" class="px-3 py-1.5 text-xs font-medium ${filterMode === 'selected' ? 'bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900' : 'text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'}">
                    Wybrane (${selectedSet.size})
                  </button>
                </div>

                <div class="inline-flex border border-neutral-300 dark:border-neutral-700 rounded-lg overflow-hidden bg-white dark:bg-neutral-950" title="Liczba zdjęć w rzędzie">
                  ${[1, 2, 3, 4, 5, 6]
                    .map(
                      (c) => `
                    <button type="button" data-cols="${c}" class="${c >= 5 ? 'hidden sm:inline-flex ' : ''}px-2 sm:px-2.5 py-1.5 text-xs ${columns === c ? 'bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 font-medium' : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'}">${c}</button>`
                    )
                    .join('')}
                </div>

                <button id="toggle-filenames-btn" data-testid="toggle-filenames-btn" type="button" title="Pokaż / ukryj nazwy plików"
                  class="px-2.5 py-1.5 text-xs border rounded-lg inline-flex items-center gap-1.5 ${
                    showFilenames
                      ? 'bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 border-neutral-900 dark:border-neutral-100 font-medium'
                      : 'border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                  }">
                  ${icon('FileText', 'w-3.5 h-3.5')}
                  <span class="hidden sm:inline">Nazwy</span>
                </button>

                <button id="clear-all-sel-btn" type="button" class="${selectedSet.size > 0 ? '' : 'hidden'} px-2.5 py-1.5 text-xs border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800">Wyczyść wybór</button>

                <button id="go-order-btn" type="button" class="px-3 py-1.5 text-xs font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200">
                  Przejdź do wysyłki (${selectedSet.size})
                </button>

                ${themeToggleButtonHtml()}
              </div>
            </div>

            ${
              allTags.length > 0
                ? `<div class="max-w-7xl mx-auto px-4 pb-2.5 flex flex-wrap items-center gap-1.5 text-xs">
                     <span class="text-neutral-400 dark:text-neutral-500 inline-flex items-center gap-1">${icon('Tag', 'w-3 h-3')} Tagi:</span>
                     <button type="button" data-tag="" class="px-2 py-0.5 rounded border ${activeTag === null ? 'bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 border-neutral-900 dark:border-neutral-100' : 'border-neutral-200 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800'}">Wszystkie</button>
                     ${allTags
                       .map(
                         (tag) => `
                       <button type="button" data-tag="${escHtml(tag)}" class="px-2 py-0.5 rounded border ${activeTag === tag ? 'bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 border-neutral-900 dark:border-neutral-100' : 'border-neutral-200 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800'}">${escHtml(tag)}</button>`
                       )
                       .join('')}
                   </div>`
                : ''
            }
          </header>

          <main class="flex-1 max-w-7xl w-full mx-auto px-4 py-6 space-y-10">
            ${
              visible.length === 0
                ? `<div class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-10 text-center text-sm text-neutral-500 dark:text-neutral-400">
                     Brak zdjęć spełniających bieżący filtr.
                   </div>`
                : `<div class="grid ${gridColsClass(columns)} gap-3">
                    ${visible
                      .map((photo, visIdx) => {
                        const isSel = selectedSet.has(photo.id);
                        const note = notesById[photo.id] ?? '';
                        const cachedThumb = pool.getCachedThumb(photo.thumbUrl);
                        return `
                          <article data-testid="client-photo-card" data-photo-id="${photo.id}" class="bg-white dark:bg-neutral-900 border-2 ${isSel ? 'border-neutral-900 dark:border-white outline outline-2 -outline-offset-2 outline-neutral-900 dark:outline-white' : 'border-neutral-200 dark:border-neutral-800'} rounded-lg overflow-hidden flex flex-col">
                            <div class="w-full aspect-square bg-neutral-100 dark:bg-neutral-800 relative overflow-hidden shrink-0 flex items-center justify-center group cursor-pointer" data-open-lb="${visIdx}">
                              <img data-enc-src="${escHtml(photo.thumbUrl)}" ${cachedThumb ? `src="${escHtml(cachedThumb)}" data-loaded="1"` : ''} alt="${escHtml(photo.meta.originalName)}"
                                class="absolute inset-0 w-full h-full object-contain ${cachedThumb ? '' : 'opacity-0'} transition-opacity" />
                              <span data-enc-error class="hidden text-xs text-neutral-400 dark:text-neutral-500 absolute inset-0 flex items-center justify-center">Błąd zdjęcia</span>
                              <button type="button" data-edit-note="${photo.id}" data-testid="photo-note-btn" title="Uwaga do zdjęcia"
                                class="${isSel ? '' : 'hidden '}z-10 absolute top-2 left-2 p-1.5 rounded-full border shadow-sm ${
                                  note
                                    ? 'text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/90 border-amber-300 dark:border-amber-700'
                                    : 'bg-white/95 dark:bg-neutral-900/90 text-neutral-700 dark:text-neutral-200 border-neutral-300 dark:border-neutral-700 hover:bg-white dark:hover:bg-neutral-800'
                                }">
                                ${icon('MessageSquare', 'w-4 h-4')}
                              </button>
                              <button type="button" data-toggle-sel="${photo.id}" data-testid="photo-select-btn" aria-label="Wybierz zdjęcie"
                                class="z-10 absolute top-2 right-2 p-1.5 rounded-full border transition-colors ${
                                  isSel
                                    ? 'bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 border-neutral-900 dark:border-neutral-100 shadow-sm'
                                    : 'bg-neutral-900/35 text-neutral-200/75 border-white/25 hover:bg-neutral-900/60 hover:text-white hover:border-white/45'
                                }">
                                ${icon(isSel ? 'Check' : 'Circle', 'w-4 h-4')}
                              </button>
                            </div>
                            <div data-card-meta class="${showFilenames || (isSel && note) ? '' : 'hidden '}p-2 space-y-1.5">
                              <div class="${showFilenames ? '' : 'hidden '}text-xs font-medium truncate" title="${escHtml(photo.meta.originalName)}">${escHtml(photo.meta.originalName)}</div>
                              <div data-testid="photo-note-preview" class="${isSel && note ? '' : 'hidden '}text-[11px] text-amber-900 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 rounded px-1.5 py-1 truncate" title="${escHtml(note)}">${escHtml(note)}</div>
                            </div>
                          </article>
                        `;
                      })
                      .join('')}
                  </div>`
            }

            <section id="order-section" class="scroll-mt-28 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-6 max-w-2xl mx-auto space-y-5">
              <div>
                <h2 class="text-lg font-semibold">Wyślij swój wybór do fotografa</h2>
                <p class="text-xs text-neutral-500 dark:text-neutral-400">
                  Wybrano <strong id="order-sel-count" class="${validation.missingPhoto ? 'text-blue-600 dark:text-blue-400' : ''}">${selectedSet.size}</strong> zdjęć. Podaj imię oraz co najmniej jedną formę kontaktu.
                </p>
              </div>

              <div id="submit-error" class="hidden p-3 text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800/70 rounded-lg"></div>

              <form id="client-order-form" data-testid="order-form" class="space-y-4" novalidate>
                <div>
                  <label class="flex items-center justify-between text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                    <span>Imię i nazwisko *</span>
                    <span id="name-req-badge" class="${validation.missingName ? '' : 'hidden '}text-[11px] font-medium text-blue-600 dark:text-blue-400">Wymagane</span>
                  </label>
                  <input id="order-name-input" name="name" type="text" required value="${escHtml(draft.client.name)}"
                    class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border rounded-lg transition-colors ${
                      validation.missingName
                        ? 'border-blue-500 dark:border-blue-400/80 ring-1 ring-blue-500/25'
                        : 'border-neutral-300 dark:border-neutral-700'
                    }" />
                </div>
                <div id="order-contact-group" class="rounded-lg border p-3.5 space-y-3 transition-colors ${
                  validation.missingContact
                    ? 'border-blue-400 dark:border-blue-500/70 bg-blue-50/40 dark:bg-blue-950/20'
                    : 'border-neutral-200 dark:border-neutral-800 bg-neutral-50/50 dark:bg-neutral-950/40'
                }">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <span class="text-xs font-medium text-neutral-700 dark:text-neutral-300">Dane kontaktowe *</span>
                    <span id="contact-req-badge" class="text-[11px] font-medium ${
                      validation.missingContact ? 'text-blue-700 dark:text-blue-400' : 'text-neutral-500 dark:text-neutral-400'
                    }">${validation.missingContact ? 'Wymagana min. 1 forma kontaktu' : 'OK — podano kontakt'}</span>
                  </div>
                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Telegram (preferowany)</label>
                      <input name="telegram" type="text" placeholder="@nick" value="${escHtml(draft.client.telegram)}"
                        class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
                    </div>
                    <div>
                      <label class="flex items-center justify-between text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                        <span>E-mail</span>
                        <span id="email-format-badge" class="${validation.invalidEmail ? '' : 'hidden '}text-[11px] font-medium text-red-600 dark:text-red-400">Nieprawidłowy format</span>
                      </label>
                      <input id="order-email-input" name="email" type="email" placeholder="jan@example.com" value="${escHtml(draft.client.email)}"
                        class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border rounded-lg transition-colors ${
                          validation.invalidEmail
                            ? 'border-red-500 dark:border-red-500/80 ring-1 ring-red-500/30'
                            : 'border-neutral-300 dark:border-neutral-700'
                        }" />
                    </div>
                    <div>
                      <label class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Telefon</label>
                      <input name="phone" type="tel" placeholder="+48..." value="${escHtml(draft.client.phone)}"
                        class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
                    </div>
                    <div>
                      <label class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Instagram</label>
                      <input name="instagram" type="text" placeholder="@profil" value="${escHtml(draft.client.instagram)}"
                        class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
                    </div>
                    <div class="sm:col-span-2">
                      <label class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Facebook</label>
                      <input name="facebook" type="text" placeholder="Imię / link do profilu" value="${escHtml(draft.client.facebook)}"
                        class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
                    </div>
                  </div>
                </div>
                <div>
                  <label class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Ogólne uwagi do sesji</label>
                  <textarea name="notes" rows="3" placeholder="Dodatkowe wskazówki dla fotografa..."
                    class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg">${escHtml(draft.client.notes)}</textarea>
                </div>

                <div id="validation-hint" class="${validation.ok ? 'hidden ' : ''}text-xs text-blue-900 dark:text-blue-200 bg-blue-50 dark:bg-blue-950/40 border border-blue-300 dark:border-blue-700/70 rounded-lg p-3">
                  Aby wysłać: ${escHtml(validation.missing.join(', '))}.
                </div>

                <button id="order-submit-btn" data-testid="order-submit" type="submit" ${!validation.ok || isSubmitting ? 'disabled' : ''}
                  class="w-full py-2.5 px-4 text-sm font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200 disabled:opacity-40 inline-flex items-center justify-center gap-2">
                  ${icon('Send', 'w-4 h-4')}
                  <span id="order-submit-label">${isSubmitting ? 'Wysyłanie...' : `Wyślij wybór (${selectedSet.size})`}</span>
                </button>
              </form>
            </section>

            ${renderContactFooter(publicInfo.contactLinks)}
          </main>
        </div>

        <div id="note-modal" class="hidden fixed inset-0 z-50 bg-black/40 dark:bg-black/70 flex items-center justify-center p-4">
          <div class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl w-full max-w-md p-5 space-y-3">
            <div class="flex items-center justify-between">
              <h3 id="note-modal-title" class="text-sm font-semibold">Uwaga do zdjęcia</h3>
              <button type="button" id="note-modal-close" class="p-1 text-neutral-500 dark:text-neutral-400">${icon('X', 'w-4 h-4')}</button>
            </div>
            <textarea id="note-modal-input" rows="3" placeholder="np. Proszę o usunięcie elementu w tle lub wersję czarno-białą..."
              class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg"></textarea>
            <div class="flex justify-end gap-2">
              <button type="button" id="note-modal-cancel" class="px-3 py-1.5 text-xs border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800">Anuluj</button>
              <button type="button" id="note-modal-save" data-testid="note-modal-save" class="px-4 py-1.5 text-xs font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg">Zapisz uwagę</button>
            </div>
          </div>
        </div>

        <div id="lightbox-modal" data-testid="lightbox-modal" class="hidden fixed inset-0 z-50 bg-black/95 text-white flex flex-col">
          <div class="px-4 py-3 flex items-center justify-between gap-3 border-b border-white/10">
            <div class="flex items-center gap-2 min-w-0 font-mono text-xs sm:text-sm tabular-nums">
              <span id="lb-counter" data-testid="lightbox-counter" class="px-2.5 py-1 rounded-md bg-white/10 border border-white/10 text-neutral-200 shrink-0"></span>
              <span id="lb-filename" data-testid="lightbox-filename" class="px-2.5 py-1 rounded-md bg-white/5 border border-white/10 text-white truncate min-w-0"></span>
              <span id="lb-selected-count" class="px-2.5 py-1 rounded-md bg-white/10 border border-white/10 text-neutral-200 shrink-0"></span>
            </div>
            <button type="button" id="lb-close-btn" data-testid="lightbox-close" class="p-1.5 rounded-lg hover:bg-white/10 shrink-0">${icon('X', 'w-5 h-5')}</button>
          </div>
          <div id="lb-stage" class="flex-1 relative flex items-center justify-center p-4 overflow-hidden select-none">
            <button type="button" id="lb-prev-btn" data-testid="lightbox-prev" aria-label="Poprzednie zdjęcie"
              class="absolute inset-y-8 left-0 w-16 sm:w-24 z-10 flex items-center justify-start pl-2 sm:pl-4 group cursor-pointer focus:outline-none">
              <span class="p-2 rounded-full bg-black/50 group-hover:bg-black/80 transition-colors">${icon('ChevronLeft', 'w-6 h-6')}</span>
            </button>
            <div id="lb-loader" class="text-xs text-neutral-400">Deszyfrowanie pełnego zdjęcia...</div>
            <img id="lb-img" data-testid="lightbox-img" alt="" class="hidden max-h-full max-w-full object-contain" />
            <button type="button" id="lb-next-btn" data-testid="lightbox-next" aria-label="Następne zdjęcie"
              class="absolute inset-y-8 right-0 w-16 sm:w-24 z-10 flex items-center justify-end pr-2 sm:pr-4 group cursor-pointer focus:outline-none">
              <span class="p-2 rounded-full bg-black/50 group-hover:bg-black/80 transition-colors">${icon('ChevronRight', 'w-6 h-6')}</span>
            </button>
          </div>
          <div class="px-4 py-3 border-t border-white/10 bg-black/80 flex flex-col items-center gap-2.5">
            <button type="button" id="lb-select-btn" data-testid="lightbox-select-btn"
              class="w-32 py-2 text-xs font-semibold rounded-full border border-white/40 hover:bg-white/10 inline-flex items-center justify-center gap-1.5 transition-colors"></button>
            <div id="lb-note-bar" class="invisible pointer-events-none w-full max-w-lg flex items-center gap-2">
              <input id="lb-note-input" data-testid="lightbox-note-input" type="text" placeholder="Wskazówka do retuszu dla tego zdjęcia..."
                class="flex-1 min-w-0 px-3 py-1.5 text-xs bg-neutral-900 border border-white/20 rounded-lg text-white" />
              <button type="button" id="lb-note-save-btn" data-testid="lightbox-note-save"
                class="px-3 py-1.5 text-xs font-medium rounded-lg border border-white/30 bg-white text-neutral-900 hover:bg-neutral-200 inline-flex items-center gap-1 shrink-0">
                ${icon('Check', 'w-3.5 h-3.5')} <span>Zapisz</span>
              </button>
            </div>
          </div>
        </div>

        ${
          showLayoutHint
            ? `<div id="layout-hint-modal" data-testid="layout-hint-modal" role="dialog" aria-label="Wskazówka układu galerii"
                 class="fixed bottom-4 inset-x-4 sm:left-auto sm:right-4 sm:w-80 z-40 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-700 rounded-xl shadow-xl p-4 space-y-3">
                 <div class="flex items-start justify-between gap-2">
                   <div class="text-xs font-semibold text-neutral-900 dark:text-neutral-100">Dostosuj widok galerii</div>
                   <button type="button" id="layout-hint-close-x" aria-label="Zamknij" class="p-0.5 text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100">${icon('X', 'w-4 h-4')}</button>
                 </div>
                 <p class="text-xs text-neutral-600 dark:text-neutral-400">
                   W górnym pasku możesz zmienić liczbę zdjęć wyświetlanych w jednym rzędzie lub wybrać układ poniżej:
                 </p>
                 <div class="flex items-center justify-between gap-2">
                   <div class="inline-flex border border-neutral-300 dark:border-neutral-700 rounded-lg overflow-hidden bg-white dark:bg-neutral-950">
                     ${[1, 2, 3, 4, 5, 6]
                       .map(
                         (c) => `
                       <button type="button" data-hint-cols="${c}" class="${c >= 5 ? 'hidden sm:inline-flex ' : ''}px-2.5 py-1 text-xs ${columns === c ? 'bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 font-medium' : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800'}">${c}</button>`
                       )
                       .join('')}
                   </div>
                   <button type="button" id="layout-hint-ok" class="px-3 py-1.5 text-xs font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200">
                     Rozumiem
                   </button>
                 </div>
               </div>`
            : ''
        }

        ${
          submissionResult
            ? `<div id="result-modal" data-testid="result-modal" class="fixed inset-0 z-50 bg-black/50 dark:bg-black/75 flex items-center justify-center p-4">
                 <div class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl w-full max-w-lg p-6 space-y-4">
                   <div class="flex items-center justify-between">
                     <h3 class="text-base font-semibold inline-flex items-center gap-2">${icon('CheckCircle2', 'w-5 h-5 text-emerald-600 dark:text-emerald-400')} Wybór został wysłany!</h3>
                     <button type="button" id="res-close-btn" class="p-1 text-neutral-500 dark:text-neutral-400">${icon('X', 'w-4 h-4')}</button>
                   </div>
                   <p class="text-xs text-neutral-600 dark:text-neutral-400">Numer zgłoszenia: <strong>#${submissionResult.id}</strong>. Zapisano ${submissionResult.items.length} zdjęć.</p>
                   <p class="text-xs text-blue-900 dark:text-blue-200 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/70 rounded-lg p-2.5">
                     Możesz skopiować swój wybór i wysłać go bezpośrednio fotografowi — może to przyspieszyć realizację.
                   </p>
                   <textarea readonly rows="6" class="w-full p-2.5 text-xs font-mono border border-neutral-200 dark:border-neutral-700 rounded-lg bg-neutral-50 dark:bg-neutral-950">${escHtml(submissionResult.summaryText)}</textarea>
                   <div id="zip-status" class="hidden text-xs text-neutral-600 dark:text-neutral-400"></div>
                   <div class="flex flex-wrap gap-2">
                     <button type="button" id="res-copy-btn" class="px-3 py-2 text-xs border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800 inline-flex items-center gap-1.5">
                       ${icon('Copy', 'w-3.5 h-3.5')} Kopiuj podsumowanie
                     </button>
                     ${
                       publicInfo.album.allowZipDownload
                         ? `<button type="button" id="res-zip-btn" data-testid="result-zip-btn" class="px-3 py-2 text-xs font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200 inline-flex items-center gap-1.5">
                              ${icon('Download', 'w-3.5 h-3.5')} Pobierz wybrane (.zip)
                            </button>`
                         : ''
                     }
                     <button type="button" id="res-clear-draft-btn" class="px-3 py-2 text-xs border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800">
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
      card.classList.toggle('dark:border-white', isSel);
      card.classList.toggle('outline', isSel);
      card.classList.toggle('outline-2', isSel);
      card.classList.toggle('-outline-offset-2', isSel);
      card.classList.toggle('outline-neutral-900', isSel);
      card.classList.toggle('dark:outline-white', isSel);
      card.classList.toggle('border-neutral-200', !isSel);
      card.classList.toggle('dark:border-neutral-800', !isSel);

      const selBtn = card.querySelector<HTMLButtonElement>('[data-toggle-sel]');
      if (selBtn) {
        selBtn.className = `z-10 absolute top-2 right-2 p-1.5 rounded-full border transition-colors ${
          isSel
            ? 'bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 border-neutral-900 dark:border-neutral-100 shadow-sm'
            : 'bg-neutral-900/35 text-neutral-200/75 border-white/25 hover:bg-neutral-900/60 hover:text-white hover:border-white/45'
        }`;
        selBtn.replaceChildren(iconSvg(isSel ? 'Check' : 'Circle', 'w-4 h-4'));
      }

      const noteBtn = card.querySelector<HTMLButtonElement>('[data-edit-note]');
      if (noteBtn) {
        noteBtn.className = `${isSel ? '' : 'hidden '}z-10 absolute top-2 left-2 p-1.5 rounded-full border shadow-sm ${
          note
            ? 'text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/90 border-amber-300 dark:border-amber-700'
            : 'bg-white/95 dark:bg-neutral-900/90 text-neutral-700 dark:text-neutral-200 border-neutral-300 dark:border-neutral-700 hover:bg-white dark:hover:bg-neutral-800'
        }`;
      }

      const cardMeta = card.querySelector<HTMLElement>('[data-card-meta]');
      if (cardMeta) {
        cardMeta.classList.toggle('hidden', !showFilenames && !(isSel && note));
      }

      const notePreview = card.querySelector<HTMLElement>('[data-testid="photo-note-preview"]');
      if (notePreview) {
        notePreview.classList.toggle('hidden', !isSel || !note);
        notePreview.textContent = note;
        notePreview.title = note;
      }
    };

    const syncOrderValidationUi = (): void => {
      const check = isFormReady();

      const orderCount = root.querySelector<HTMLElement>('#order-sel-count');
      if (orderCount) {
        orderCount.textContent = String(selectedSet.size);
        orderCount.classList.toggle('text-blue-600', check.missingPhoto);
        orderCount.classList.toggle('dark:text-blue-400', check.missingPhoto);
      }

      const nameInput = root.querySelector<HTMLInputElement>('#order-name-input');
      if (nameInput) {
        nameInput.classList.toggle('border-blue-500', check.missingName);
        nameInput.classList.toggle('dark:border-blue-400/80', check.missingName);
        nameInput.classList.toggle('ring-1', check.missingName);
        nameInput.classList.toggle('ring-blue-500/25', check.missingName);
        nameInput.classList.toggle('border-neutral-300', !check.missingName);
        nameInput.classList.toggle('dark:border-neutral-700', !check.missingName);
      }
      root.querySelector<HTMLElement>('#name-req-badge')?.classList.toggle('hidden', !check.missingName);

      const contactGroup = root.querySelector<HTMLElement>('#order-contact-group');
      if (contactGroup) {
        contactGroup.classList.toggle('border-blue-400', check.missingContact);
        contactGroup.classList.toggle('dark:border-blue-500/70', check.missingContact);
        contactGroup.classList.toggle('bg-blue-50/40', check.missingContact);
        contactGroup.classList.toggle('dark:bg-blue-950/20', check.missingContact);
        contactGroup.classList.toggle('border-neutral-200', !check.missingContact);
        contactGroup.classList.toggle('dark:border-neutral-800', !check.missingContact);
        contactGroup.classList.toggle('bg-neutral-50/50', !check.missingContact);
        contactGroup.classList.toggle('dark:bg-neutral-950/40', !check.missingContact);
      }
      const contactBadge = root.querySelector<HTMLElement>('#contact-req-badge');
      if (contactBadge) {
        contactBadge.textContent = check.missingContact ? 'Wymagana min. 1 forma kontaktu' : 'OK — podano kontakt';
        contactBadge.classList.toggle('text-blue-700', check.missingContact);
        contactBadge.classList.toggle('dark:text-blue-400', check.missingContact);
        contactBadge.classList.toggle('text-neutral-500', !check.missingContact);
        contactBadge.classList.toggle('dark:text-neutral-400', !check.missingContact);
      }

      const emailInput = root.querySelector<HTMLInputElement>('#order-email-input');
      if (emailInput) {
        emailInput.classList.toggle('border-red-500', check.invalidEmail);
        emailInput.classList.toggle('dark:border-red-500/80', check.invalidEmail);
        emailInput.classList.toggle('ring-1', check.invalidEmail);
        emailInput.classList.toggle('ring-red-500/30', check.invalidEmail);
        emailInput.classList.toggle('border-neutral-300', !check.invalidEmail);
        emailInput.classList.toggle('dark:border-neutral-700', !check.invalidEmail);
      }
      root.querySelector<HTMLElement>('#email-format-badge')?.classList.toggle('hidden', !check.invalidEmail);

      const submitBtn = root.querySelector<HTMLButtonElement>('#order-submit-btn');
      if (submitBtn) submitBtn.disabled = !check.ok || isSubmitting;

      const valHint = root.querySelector<HTMLElement>('#validation-hint');
      if (valHint) {
        valHint.classList.toggle('hidden', check.ok);
        if (!check.ok) valHint.textContent = `Aby wysłać: ${check.missing.join(', ')}.`;
      }
    };

    const syncSelectionUi = (photoIds?: number[]): void => {
      const filterSelBtn = root.querySelector<HTMLElement>('[data-testid="filter-selected"]');
      if (filterSelBtn) filterSelBtn.textContent = `Wybrane (${selectedSet.size})`;

      const clearBtn = root.querySelector<HTMLElement>('#clear-all-sel-btn');
      if (clearBtn) clearBtn.classList.toggle('hidden', selectedSet.size === 0);

      const goOrderBtn = root.querySelector<HTMLElement>('#go-order-btn');
      if (goOrderBtn) goOrderBtn.textContent = `Przejdź do wysyłki (${selectedSet.size})`;

      const submitLabel = root.querySelector<HTMLElement>('#order-submit-label');
      if (submitLabel && !isSubmitting) submitLabel.textContent = `Wyślij wybór (${selectedSet.size})`;

      syncOrderValidationUi();

      if (photoIds) {
        for (const id of photoIds) syncCardUi(id);
      }
    };

    const bindGalleryEvents = (visible: ClientPhoto[]): void => {
      root.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          filterMode = btn.dataset.filter as 'all' | 'selected';
          renderGallery();
          if (filterMode === 'selected') {
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }
        });
      });

      root.querySelectorAll<HTMLButtonElement>('[data-cols]').forEach((btn) => {
        btn.addEventListener('click', () => {
          columns = Number(btn.dataset.cols) || 4;
          localStorage.setItem('proofing_gallery_cols', String(columns));
          renderGallery();
        });
      });

      const dismissLayoutHint = (): void => {
        showLayoutHint = false;
        localStorage.setItem('proofing_cols_hint_seen', '1');
        root.querySelector('#layout-hint-modal')?.remove();
      };
      root.querySelector('#layout-hint-ok')?.addEventListener('click', dismissLayoutHint);
      root.querySelector('#layout-hint-close-x')?.addEventListener('click', dismissLayoutHint);
      root.querySelectorAll<HTMLButtonElement>('[data-hint-cols]').forEach((btn) => {
        btn.addEventListener('click', () => {
          columns = Number(btn.dataset.hintCols) || 4;
          localStorage.setItem('proofing_gallery_cols', String(columns));
          showLayoutHint = false;
          localStorage.setItem('proofing_cols_hint_seen', '1');
          renderGallery();
        });
      });

      root.querySelectorAll<HTMLButtonElement>('[data-tag]').forEach((btn) => {
        btn.addEventListener('click', () => {
          activeTag = btn.dataset.tag || null;
          renderGallery();
        });
      });

      root.querySelector('#toggle-filenames-btn')?.addEventListener('click', () => {
        showFilenames = !showFilenames;
        renderGallery();
      });

      root.querySelector('#go-order-btn')?.addEventListener('click', () => {
        const orderSection = root.querySelector<HTMLElement>('#order-section');
        if (!orderSection) return;
        const headerHeight = root.querySelector('header')?.getBoundingClientRect().height ?? 0;
        const targetTop = orderSection.getBoundingClientRect().top + window.scrollY - headerHeight - 16;
        window.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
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
      const lbSelectedCount = root.querySelector<HTMLElement>('#lb-selected-count')!;
      const lbSelectBtn = root.querySelector<HTMLButtonElement>('#lb-select-btn')!;
      const lbNoteBar = root.querySelector<HTMLElement>('#lb-note-bar')!;
      const lbNoteInput = root.querySelector<HTMLInputElement>('#lb-note-input')!;
      const lbNoteSaveBtn = root.querySelector<HTMLButtonElement>('#lb-note-save-btn')!;

      const updateLbControls = (photo: ClientPhoto, idx: number): void => {
        lbCounter.textContent = `${idx + 1} / ${visible.length}`;
        lbFilename.textContent = photo.meta.originalName;
        lbSelectedCount.textContent = `Wybrane: ${selectedSet.size} / ${photos.length}`;
        const isSel = selectedSet.has(photo.id);
        const span = document.createElement('span');
        span.textContent = isSel ? 'Wybrane' : 'Wybierz';
        lbSelectBtn.replaceChildren(iconSvg(isSel ? 'Check' : 'Circle', 'w-4 h-4'), span);
        lbSelectBtn.className = `w-32 py-2 text-xs font-semibold rounded-full border inline-flex items-center justify-center gap-1.5 transition-colors ${
          isSel
            ? 'bg-white text-neutral-900 border-white hover:bg-neutral-200'
            : 'bg-transparent text-white border-white/40 hover:bg-white/10'
        }`;
        lbImg.classList.toggle('ring-2', isSel);
        lbImg.classList.toggle('ring-white', isSel);
        lbNoteBar.classList.toggle('invisible', !isSel);
        lbNoteBar.classList.toggle('pointer-events-none', !isSel);
        lbNoteInput.tabIndex = isSel ? 0 : -1;
        lbNoteSaveBtn.tabIndex = isSel ? 0 : -1;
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
        for (const offset of [1, -1, 2]) {
          const candidate = (targetIndex + offset + len) % len;
          if (candidate !== targetIndex && !lookaheadIndices.includes(candidate)) {
            lookaheadIndices.push(candidate);
          }
        }

        const protectedUrls = new Set<string>([photo.fullUrl]);
        for (const lIdx of lookaheadIndices) {
          protectedUrls.add(visible[lIdx].fullUrl);
        }

        const triggerLookahead = (): void => {
          void (async () => {
            for (const lIdx of lookaheadIndices) {
              if (lightboxIndex !== targetIndex) return;
              await pool.preloadFull(visible[lIdx].fullUrl, keyInfo, protectedUrls).catch(() => {});
            }
          })();
        };

        const cachedFull = pool.getCachedFull(photo.fullUrl);
        if (cachedFull) {
          lbImg.onload = null;
          lbImg.src = cachedFull;
          lbImg.classList.remove('hidden', 'opacity-60');
          lbLoader.classList.add('hidden');
          triggerLookahead();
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
          triggerLookahead();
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

      const saveLbNote = (showFeedback = false): void => {
        if (lightboxIndex === null) return;
        const photo = visible[lightboxIndex];
        if (!selectedSet.has(photo.id)) return;
        const v = lbNoteInput.value.trim();
        if (v) notesById[photo.id] = v;
        else delete notesById[photo.id];
        persistDraft();
        if (showFeedback) {
          const span = lbNoteSaveBtn.querySelector('span');
          if (span) {
            span.textContent = 'Zapisano';
            window.setTimeout(() => {
              span.textContent = 'Zapisz';
            }, 1200);
          }
          lbNoteInput.blur();
        }
      };

      lbNoteInput.addEventListener('input', () => saveLbNote(false));
      lbNoteInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveLbNote(true);
        }
      });
      lbNoteSaveBtn.addEventListener('click', () => saveLbNote(true));

      let touchStartX = 0;
      const lbStage = root.querySelector<HTMLElement>('#lb-stage');
      lbStage?.addEventListener('click', (e) => {
        if (e.target === lbStage || e.target === lbLoader) {
          closeLightbox();
        }
      });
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
        syncOrderValidationUi();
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
    <footer class="pt-6 border-t border-neutral-200 dark:border-neutral-800 flex flex-wrap items-center justify-center gap-3 text-xs text-neutral-600 dark:text-neutral-400">
      <span>Kontakt z fotografem:</span>
      ${entries
        .map(
          ([label, href]) => `
        <a href="${escHtml(href)}" target="_blank" rel="noopener noreferrer"
          class="px-3 py-1.5 bg-white dark:bg-neutral-900 border border-neutral-300 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800 inline-flex items-center gap-1">
          <span>${escHtml(label)}</span>
          ${icon('ExternalLink', 'w-3 h-3')}
        </a>`
        )
        .join('')}
    </footer>
  `;
}
