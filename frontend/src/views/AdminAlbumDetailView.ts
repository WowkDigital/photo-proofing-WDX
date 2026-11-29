import {
  api,
  ApiClientError,
  type AdminAlbum,
  type AdminPhoto,
  type SelectionRecord,
  type ThumbBundleManifestItem,
} from '../lib/api';
import {
  decryptMeta,
  encryptBytes,
  encryptMeta,
  generateAlbumKey,
  parseAndCanonicalizeKey,
  processImageForUpload,
  type AlbumKeyInfo,
  type PhotoMeta,
} from '../lib/crypto';
import { copyToClipboard, escHtml, formatUtcDate } from '../lib/dom';
import { icon, renderIcons } from '../lib/icons';
import { EncryptedImagePool, observeDecryptedImages } from '../lib/imageLoader';

interface DecodedAdminPhoto extends AdminPhoto {
  meta: PhotoMeta;
}

interface UploadQueueItem {
  id: string;
  file: File;
  status: 'pending' | 'processing' | 'done' | 'error';
  error?: string;
}

export async function renderAdminAlbumDetail(
  container: HTMLElement,
  albumId: number,
  navigate: (path: string) => void
): Promise<() => void> {
  const pool = new EncryptedImagePool();
  const observers: IntersectionObserver[] = [];

  container.innerHTML = `<div class="text-sm text-neutral-500">Ładowanie albumu...</div>`;

  let album: AdminAlbum;
  let rawPhotos: AdminPhoto[] = [];
  let thumbBundles: ThumbBundleManifestItem[] = [];
  let selections: SelectionRecord[] = [];
  let vaultKeys: Record<string, string> = {};

  try {
    const [albRes, photoRes, selRes, vaultRes] = await Promise.all([
      api.getAlbum(albumId),
      api.listAlbumPhotos(albumId),
      api.listSelections(albumId),
      api.getVault(),
    ]);
    album = albRes.album;
    rawPhotos = photoRes.photos;
    thumbBundles = photoRes.thumbBundles ?? [];
    selections = selRes.selections;
    vaultKeys = vaultRes.keys;
  } catch (err) {
    const msg = err instanceof ApiClientError ? err.message : 'Nie udało się załadować albumu.';
    container.innerHTML = `<div class="p-4 bg-white border border-red-200 rounded-xl text-sm text-red-700">${escHtml(msg)}</div>`;
    return () => pool.dispose();
  }

  let activeKey: AlbumKeyInfo | null = null;
  if (album.encryptionKeyHash && vaultKeys[album.encryptionKeyHash]) {
    try {
      activeKey = await parseAndCanonicalizeKey(vaultKeys[album.encryptionKeyHash]);
    } catch {
      activeKey = null;
    }
  }

  let activeTab: 'selections' | 'photos' | 'upload' = selections.length > 0 ? 'selections' : rawPhotos.length > 0 ? 'photos' : 'upload';
  const selectedPhotoIds = new Set<number>();
  let uploadQueue: UploadQueueItem[] = [];
  let isUploading = false;
  let bannerMsg = '';
  let bannerErr = false;

  const decodePhotos = async (): Promise<DecodedAdminPhoto[]> => {
    const out: DecodedAdminPhoto[] = [];
    for (const p of rawPhotos) {
      let meta: PhotoMeta = {
        originalName: p.storageName,
        takenAt: p.takenAt,
        tags: [],
        caption: '',
        quality: null,
        group: null,
      };
      if (activeKey) {
        try {
          meta = await decryptMeta(p.encryptedMeta, activeKey.cryptoKey);
        } catch {
          // keep fallback
        }
      }
      out.push({ ...p, meta });
    }
    return out;
  };

  const refreshData = async (): Promise<void> => {
    const [albRes, photoRes, selRes, vaultRes] = await Promise.all([
      api.getAlbum(albumId),
      api.listAlbumPhotos(albumId),
      api.listSelections(albumId),
      api.getVault(),
    ]);
    album = albRes.album;
    rawPhotos = photoRes.photos;
    thumbBundles = photoRes.thumbBundles ?? [];
    selections = selRes.selections;
    vaultKeys = vaultRes.keys;
    if (album.encryptionKeyHash && vaultKeys[album.encryptionKeyHash]) {
      activeKey = await parseAndCanonicalizeKey(vaultKeys[album.encryptionKeyHash]);
    }
  };

  const render = async (): Promise<void> => {
    observers.forEach((o) => o.disconnect());
    observers.length = 0;

    const decodedPhotos = await decodePhotos();
    const photoMap = new Map(decodedPhotos.map((p) => [p.id, p]));

    const shareUrl = activeKey
      ? `${window.location.origin}/album/${album.slug}#${activeKey.base64}`
      : `${window.location.origin}/album/${album.slug}`;

    container.innerHTML = `
      <div class="space-y-5">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div class="flex items-center gap-2 text-xs text-neutral-500 mb-1">
              <a href="/admin" data-nav="/admin" class="hover:text-neutral-900">Albumy</a>
              <span>/</span>
              <span>#${album.id}</span>
            </div>
            <h1 class="text-xl font-semibold">${escHtml(album.publicTitle)}</h1>
            <p class="text-xs text-neutral-500">
              ${album.internalName ? `Notatki: <strong>${escHtml(album.internalName)}</strong> • ` : ''}Slug: <code>${escHtml(album.slug)}</code>
              ${album.hasPassword ? ' • <span class="text-neutral-800 font-medium">Chroniony hasłem</span>' : ''}
              ${album.isSensitive ? ' • <span class="px-1.5 py-0.5 text-[11px] font-medium bg-rose-100 text-rose-800 rounded">Sensitive</span>' : ''}
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            ${
              activeKey
                ? `<button id="copy-share-link" data-testid="copy-share-link" type="button" class="px-3 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 inline-flex items-center gap-1.5">
                     ${icon('Copy', 'w-3.5 h-3.5')} Kopiuj link klienta
                   </button>
                   <a href="${escHtml(shareUrl)}" data-testid="client-share-link" target="_blank" rel="noopener noreferrer"
                     class="px-3 py-1.5 text-xs border border-neutral-300 bg-white rounded-lg hover:bg-neutral-100 inline-flex items-center gap-1.5">
                     ${icon('ExternalLink', 'w-3.5 h-3.5')} Otwórz jako klient
                   </a>`
                : `<span class="px-3 py-1.5 text-xs bg-amber-50 border border-amber-200 text-amber-800 rounded-lg inline-flex items-center gap-1.5">
                     ${icon('KeyRound', 'w-3.5 h-3.5')} Brak klucza w sejfie
                   </span>`
            }
          </div>
        </div>

        ${
          !activeKey && album.encryptionKeyHash
            ? `<form id="unlock-vault-key-form" class="p-4 bg-amber-50 border border-amber-200 rounded-xl flex flex-wrap items-center gap-2">
                 <span class="text-xs text-amber-900 font-medium">Wklej klucz albumu, aby odszyfrować zdjęcia i zapisać go w sejfie:</span>
                 <input id="manual-vault-key" type="text" required placeholder="Klucz lub link #..." class="flex-1 min-w-[220px] px-3 py-1.5 text-xs bg-white border border-amber-300 rounded-lg font-mono" />
                 <button type="submit" class="px-3 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-lg">Zapisz w sejfie</button>
               </form>`
            : ''
        }

        <div id="detail-banner" class="${bannerMsg ? '' : 'hidden'} p-3 text-xs rounded-lg border ${
          bannerErr ? 'bg-red-50 border-red-200 text-red-700' : 'bg-white border-neutral-200 text-neutral-800'
        }">${escHtml(bannerMsg)}</div>

        <div class="flex items-center gap-1 border-b border-neutral-200">
          ${[
            { id: 'selections', label: `Wybory klientów (${selections.length})` },
            { id: 'photos', label: `Zdjęcia (${decodedPhotos.length})` },
            { id: 'upload', label: 'Dodaj zdjęcia' },
          ]
            .map(
              (tab) => `
            <button type="button" data-tab="${tab.id}" data-testid="tab-${tab.id}"
              class="px-4 py-2 text-xs font-medium border-b-2 -mb-px ${
                activeTab === tab.id
                  ? 'border-neutral-900 text-neutral-900'
                  : 'border-transparent text-neutral-500 hover:text-neutral-900'
              }">
              ${escHtml(tab.label)}
            </button>`
            )
            .join('')}
        </div>

        <div id="tab-body">
          ${renderTabBody(decodedPhotos, photoMap)}
        </div>
      </div>
    `;
    renderIcons();

    if (activeKey && thumbBundles.length > 0) {
      const idToThumbUrl = new Map<number, string>(
        decodedPhotos.map((p) => [
          p.id,
          `/api/v1/albums/${album.id}/photos/${p.id}/file?variant=thumb&v=${encodeURIComponent(p.storageName)}`,
        ])
      );
      pool.registerThumbBundles(
        thumbBundles,
        (hash) => `/api/v1/albums/${album.id}/thumb-bundles/${encodeURIComponent(hash)}`,
        idToThumbUrl
      );
    }

    if (activeKey && (activeTab === 'photos' || activeTab === 'selections')) {
      observers.push(observeDecryptedImages(container, pool, activeKey));
    }

    bindCommonEvents();
    if (activeTab === 'selections') bindSelectionsEvents(photoMap);
    if (activeTab === 'photos') bindPhotosEvents(decodedPhotos);
    if (activeTab === 'upload') bindUploadEvents();
  };

  const renderTabBody = (decodedPhotos: DecodedAdminPhoto[], photoMap: Map<number, DecodedAdminPhoto>): string => {
    if (activeTab === 'selections') {
      if (selections.length === 0) {
        return `<div class="bg-white border border-neutral-200 rounded-xl p-10 text-center text-sm text-neutral-500">Klienci nie przesłali jeszcze żadnego wyboru w tym albumie.</div>`;
      }
      return `
        <div class="space-y-4">
          ${selections
            .map((sel) => {
              const contacts = [
                sel.client.telegram ? `TG: ${sel.client.telegram}` : '',
                sel.client.email ? `Email: ${sel.client.email}` : '',
                sel.client.phone ? `Tel: ${sel.client.phone}` : '',
                sel.client.instagram ? `IG: ${sel.client.instagram}` : '',
                sel.client.facebook ? `FB: ${sel.client.facebook}` : '',
              ]
                .filter(Boolean)
                .join(' • ');

              return `
                <div data-testid="selection-card" class="bg-white border border-neutral-200 rounded-xl p-4 space-y-4">
                  <div class="flex flex-wrap items-start justify-between gap-3">
                    <div class="space-y-1">
                      <div class="flex items-center gap-2">
                        <h3 class="font-semibold text-sm">${escHtml(sel.client.name)}</h3>
                        <span class="text-xs text-neutral-400">• ${escHtml(formatUtcDate(sel.createdAt))}</span>
                        <span class="text-xs px-2 py-0.5 bg-neutral-100 rounded">${sel.items.length} zdjęć</span>
                      </div>
                      <p class="text-xs text-neutral-600">${escHtml(contacts || 'Brak danych kontaktowych')}</p>
                      ${
                        sel.client.notes
                          ? `<p class="text-xs bg-neutral-50 border border-neutral-200 rounded-lg p-2 text-neutral-700">${escHtml(sel.client.notes)}</p>`
                          : ''
                      }
                    </div>
                    <div class="flex items-center gap-2">
                      <select data-sel-status="${sel.id}" data-testid="selection-status-select" class="px-2.5 py-1.5 text-xs border border-neutral-300 rounded-lg bg-white">
                        <option value="new" ${sel.status === 'new' ? 'selected' : ''}>Nowy</option>
                        <option value="processing" ${sel.status === 'processing' ? 'selected' : ''}>W trakcie</option>
                        <option value="completed" ${sel.status === 'completed' ? 'selected' : ''}>Zakończony</option>
                      </select>
                      <button type="button" data-copy-sel-lines="${sel.id}" class="px-2.5 py-1.5 text-xs border border-neutral-300 rounded-lg hover:bg-neutral-100">Kopiuj nazwy</button>
                      <button type="button" data-copy-sel-base="${sel.id}" class="px-2.5 py-1.5 text-xs border border-neutral-300 rounded-lg hover:bg-neutral-100">Bez .ext</button>
                      <button type="button" data-del-sel="${sel.id}" data-testid="delete-selection-btn" class="p-1.5 text-xs border border-red-200 text-red-700 rounded-lg hover:bg-red-50" title="Usuń wybór">
                        ${icon('Trash2', 'w-3.5 h-3.5')}
                      </button>
                    </div>
                  </div>

                  <div class="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-2.5">
                    ${sel.items
                      .map((it) => {
                        const resolved = photoMap.get(it.photoId);
                        const label = resolved?.meta.originalName || it.originalName || it.storageName;
                        const vName = resolved?.storageName || it.storageName;
                        const thumbUrl = `/api/v1/albums/${album.id}/photos/${it.photoId}/file?variant=thumb&v=${encodeURIComponent(vName)}`;
                        return `
                          <div class="border border-neutral-200 rounded-lg overflow-hidden bg-neutral-50">
                            <div class="aspect-square bg-neutral-100 flex items-center justify-center">
                              ${
                                activeKey
                                  ? `<img data-enc-src="${escHtml(thumbUrl)}" alt="${escHtml(label)}" class="w-full h-full object-contain opacity-0 transition-opacity" />
                                     <span data-enc-error class="hidden text-[11px] text-neutral-400">Błąd</span>`
                                  : `<span class="text-[11px] text-neutral-400">Zaszyfrowane</span>`
                              }
                            </div>
                            <div class="p-1.5 space-y-0.5">
                              <div class="text-[11px] font-medium truncate" title="${escHtml(label)}">${escHtml(label)}</div>
                              ${
                                it.note
                                  ? `<div class="text-[10px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-1 py-0.5 break-words">${escHtml(it.note)}</div>`
                                  : ''
                              }
                            </div>
                          </div>
                        `;
                      })
                      .join('')}
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      `;
    }

    if (activeTab === 'photos') {
      if (decodedPhotos.length === 0) {
        return `<div class="bg-white border border-neutral-200 rounded-xl p-10 text-center text-sm text-neutral-500">Album nie zawiera jeszcze zdjęć. Przejdź do zakładki „Dodaj zdjęcia”.</div>`;
      }
      return `
        <div class="space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-2 bg-white border border-neutral-200 rounded-xl p-3">
            <div class="flex items-center gap-2 text-xs">
              <button id="select-all-photos" type="button" class="px-2.5 py-1.5 border border-neutral-300 rounded-lg hover:bg-neutral-100">Zaznacz wszystkie</button>
              <button id="clear-selected-photos" type="button" class="px-2.5 py-1.5 border border-neutral-300 rounded-lg hover:bg-neutral-100">Odznacz</button>
              <span class="text-neutral-500">Zaznaczono: <strong>${selectedPhotoIds.size}</strong></span>
            </div>
            <button id="bulk-delete-btn" data-testid="bulk-delete-btn" type="button" ${selectedPhotoIds.size === 0 ? 'disabled' : ''}
              class="px-3 py-1.5 text-xs font-medium bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-40 inline-flex items-center gap-1.5">
              ${icon('Trash2', 'w-3.5 h-3.5')} Usuń zaznaczone (${selectedPhotoIds.size})
            </button>
          </div>

          <div class="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-3">
            ${decodedPhotos
              .map((photo) => {
                const isCover = album.coverPhotoId === photo.id;
                const isChecked = selectedPhotoIds.has(photo.id);
                const thumbUrl = `/api/v1/albums/${album.id}/photos/${photo.id}/file?variant=thumb&v=${encodeURIComponent(photo.storageName)}`;
                return `
                  <div data-testid="photo-card" class="bg-white border ${isChecked ? 'border-neutral-900 ring-2 ring-neutral-900/15' : 'border-neutral-200'} rounded-lg overflow-hidden flex flex-col">
                    <div class="aspect-square bg-neutral-100 relative flex items-center justify-center">
                      ${
                        activeKey
                          ? `<img data-enc-src="${escHtml(thumbUrl)}" alt="${escHtml(photo.meta.originalName)}" class="w-full h-full object-contain opacity-0 transition-opacity" />
                             <span data-enc-error class="hidden text-xs text-neutral-400">Błąd</span>`
                          : `<span class="text-xs text-neutral-400">Zaszyfrowane</span>`
                      }
                      <label class="absolute top-1.5 left-1.5 bg-white/90 rounded p-1 border border-neutral-200 cursor-pointer">
                        <input type="checkbox" data-photo-check="${photo.id}" data-testid="photo-check" ${isChecked ? 'checked' : ''} class="block" />
                      </label>
                      <button type="button" data-set-cover="${photo.id}" data-testid="set-cover-btn" title="${isCover ? 'Aktualna okładka' : 'Ustaw jako okładkę'}"
                        class="absolute top-1.5 right-1.5 p-1 rounded border ${
                          isCover ? 'bg-neutral-900 text-white border-neutral-900' : 'bg-white/90 text-neutral-600 border-neutral-200 hover:text-neutral-900'
                        }">
                        ${icon('Star', 'w-3.5 h-3.5')}
                      </button>
                    </div>
                    <div class="p-2 space-y-1 flex-1 flex flex-col justify-between">
                      <div class="text-[11px] font-medium truncate" title="${escHtml(photo.meta.originalName)}">${escHtml(photo.meta.originalName)}</div>
                      ${
                        photo.meta.tags.length > 0
                          ? `<div class="flex flex-wrap gap-1">${photo.meta.tags.slice(0, 3).map((t) => `<span class="px-1 py-0.5 text-[10px] bg-neutral-100 rounded">${escHtml(t)}</span>`).join('')}</div>`
                          : ''
                      }
                      <button type="button" data-del-photo="${photo.id}" class="w-full py-1 text-[11px] text-red-700 border border-red-200 rounded hover:bg-red-50">
                        Usuń
                      </button>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      `;
    }

    const failedCount = uploadQueue.filter((q) => q.status === 'error').length;
    return `
      <div class="bg-white border border-neutral-200 rounded-xl p-5 space-y-4">
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div class="md:col-span-2 space-y-2">
            <label class="block text-xs font-medium text-neutral-700">Klucz szyfrowania albumu (E2E AES-256-GCM)</label>
            ${
              album.encryptionKeyHash
                ? `<input id="upload-key-input" type="text" value="${escHtml(activeKey?.base64 ?? '')}"
                     placeholder="${activeKey ? '' : 'Wklej istniejący klucz przypisany do tego albumu...'}"
                     ${activeKey ? 'readonly' : ''}
                     class="w-full px-3 py-2 text-xs font-mono border border-neutral-300 rounded-lg bg-neutral-50" />`
                : `<div class="flex gap-2">
                     <input id="upload-key-input" type="text" value="${escHtml(activeKey?.base64 ?? '')}"
                       placeholder="Pozostaw wygenerowany klucz lub wklej własny"
                       class="flex-1 px-3 py-2 text-xs font-mono border border-neutral-300 rounded-lg" />
                     <button id="gen-new-key-btn" type="button" class="px-3 py-2 text-xs border border-neutral-300 rounded-lg hover:bg-neutral-100 shrink-0">
                       Nowy klucz
                     </button>
                   </div>`
            }
          </div>
          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="block text-xs font-medium text-neutral-700 mb-1">Max bok (px)</label>
              <input id="upload-max-edge" type="number" min="600" max="6000" value="2048" class="w-full px-2.5 py-2 text-xs border border-neutral-300 rounded-lg" />
            </div>
            <div>
              <label class="block text-xs font-medium text-neutral-700 mb-1">Jakość JPEG (%)</label>
              <input id="upload-quality" type="number" min="40" max="100" value="85" class="w-full px-2.5 py-2 text-xs border border-neutral-300 rounded-lg" />
            </div>
          </div>
        </div>

        <div id="upload-dropzone" class="border-2 border-dashed border-neutral-300 rounded-xl p-8 text-center space-y-2 hover:border-neutral-500 transition-colors">
          <div class="flex justify-center text-neutral-500">${icon('Upload', 'w-6 h-6')}</div>
          <div class="text-sm font-medium">Przeciągnij zdjęcia tutaj lub wybierz pliki z dysku</div>
          <div class="text-xs text-neutral-500">Obsługiwane: JPG, PNG, GIF, WebP oraz Sony ARW (kompresja + szyfrowanie w przeglądarce)</div>
          <div>
            <input id="upload-file-input" data-testid="upload-file-input" type="file" multiple accept="image/jpeg,image/png,image/gif,image/webp,.arw,.ARW" class="hidden" />
            <button id="pick-files-btn" type="button" class="mt-2 px-4 py-2 text-xs font-medium border border-neutral-300 rounded-lg hover:bg-neutral-100">
              Wybierz pliki
            </button>
          </div>
        </div>

        ${
          uploadQueue.length > 0
            ? `<div class="space-y-3">
                 <div class="flex flex-wrap items-center justify-between gap-2">
                   <span class="text-xs text-neutral-600">Kolejka plików: <strong>${uploadQueue.length}</strong> (błędów: ${failedCount})</span>
                   <div class="flex items-center gap-2">
                     ${
                       failedCount > 0 && !isUploading
                         ? `<button id="retry-failed-btn" type="button" class="px-3 py-1.5 text-xs border border-amber-300 bg-amber-50 text-amber-900 rounded-lg">Ponów nieudane (${failedCount})</button>`
                         : ''
                     }
                     <button id="clear-queue-btn" type="button" ${isUploading ? 'disabled' : ''} class="px-3 py-1.5 text-xs border border-neutral-300 rounded-lg hover:bg-neutral-100 disabled:opacity-40">Wyczyść listę</button>
                     <button id="start-upload-btn" data-testid="upload-submit" type="button" ${isUploading ? 'disabled' : ''} class="px-4 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 disabled:opacity-40">
                       ${isUploading ? 'Wysyłanie...' : 'Zaszyfruj i wyślij'}
                     </button>
                   </div>
                 </div>
                 <div class="max-h-60 overflow-y-auto divide-y divide-neutral-100 border border-neutral-200 rounded-lg text-xs">
                   ${uploadQueue
                     .map(
                       (item) => `
                     <div class="px-3 py-2 flex items-center justify-between gap-2">
                       <span class="truncate">${escHtml(item.file.name)}</span>
                       <div class="flex items-center gap-2 shrink-0">
                         ${
                           item.status === 'pending'
                             ? `<span class="text-neutral-500">Oczekuje</span>`
                             : item.status === 'processing'
                             ? `<span class="text-blue-700 font-medium">Przetwarzanie...</span>`
                             : item.status === 'done'
                             ? `<span class="text-emerald-700 font-medium">Wysłano</span>`
                             : `<span class="text-red-700 font-medium" title="${escHtml(item.error ?? '')}">Błąd: ${escHtml(item.error ?? 'nieznany')}</span>`
                         }
                         ${
                           !isUploading && item.status !== 'done'
                             ? `<button type="button" data-remove-q="${escHtml(item.id)}" class="text-neutral-400 hover:text-neutral-900">${icon('X', 'w-3.5 h-3.5')}</button>`
                             : ''
                         }
                       </div>
                     </div>`
                     )
                     .join('')}
                 </div>
               </div>`
            : ''
        }
      </div>
    `;
  };

  const bindCommonEvents = (): void => {
    container.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = btn.dataset.tab as 'selections' | 'photos' | 'upload';
        if (t && !isUploading) {
          activeTab = t;
          void render();
        }
      });
    });

    container.querySelector('#copy-share-link')?.addEventListener('click', async () => {
      if (!activeKey) return;
      const url = `${window.location.origin}/album/${album.slug}#${activeKey.base64}`;
      await copyToClipboard(url);
      bannerMsg = 'Skopiowano link udostępniania do schowka.';
      bannerErr = false;
      void render();
    });

    container.querySelector<HTMLFormElement>('#unlock-vault-key-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = container.querySelector<HTMLInputElement>('#manual-vault-key');
      const raw = input?.value.trim() ?? '';
      if (!raw) return;
      try {
        const parsed = await parseAndCanonicalizeKey(raw);
        if (album.encryptionKeyHash && parsed.hash !== album.encryptionKeyHash) {
          bannerMsg = 'Podany klucz nie pasuje do hasha szyfrowania tego albumu.';
          bannerErr = true;
          void render();
          return;
        }
        await api.saveVaultKey(parsed.base64);
        activeKey = parsed;
        bannerMsg = 'Klucz zapisany w sejfie i odszyfrowany.';
        bannerErr = false;
        void render();
      } catch (err) {
        bannerMsg = err instanceof Error ? err.message : 'Nieprawidłowy klucz.';
        bannerErr = true;
        void render();
      }
    });
  };

  const bindSelectionsEvents = (photoMap: Map<number, DecodedAdminPhoto>): void => {
    container.querySelectorAll<HTMLSelectElement>('[data-sel-status]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const id = Number(sel.dataset.selStatus);
        const status = sel.value as 'new' | 'processing' | 'completed';
        try {
          await api.updateSelectionStatus(id, status);
          const item = selections.find((s) => s.id === id);
          if (item) item.status = status;
          bannerMsg = `Zaktualizowano status wyboru #${id}.`;
          bannerErr = false;
          void render();
        } catch (err) {
          bannerMsg = err instanceof ApiClientError ? err.message : 'Błąd zmiany statusu.';
          bannerErr = true;
          void render();
        }
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-del-sel]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.delSel);
        if (!confirm(`Usunąć wybór #${id}?`)) return;
        try {
          await api.deleteSelection(id);
          selections = selections.filter((s) => s.id !== id);
          bannerMsg = `Usunięto wybór #${id}.`;
          bannerErr = false;
          void render();
        } catch (err) {
          bannerMsg = err instanceof ApiClientError ? err.message : 'Błąd usuwania wyboru.';
          bannerErr = true;
          void render();
        }
      });
    });

    const copyNames = async (selId: number, stripExt: boolean): Promise<void> => {
      const s = selections.find((x) => x.id === selId);
      if (!s) return;
      const lines = s.items.map((it) => {
        const name = photoMap.get(it.photoId)?.meta.originalName || it.originalName || it.storageName;
        return stripExt ? name.replace(/\.[^/.]+$/, '') : name;
      });
      await copyToClipboard(lines.join('\n'));
      bannerMsg = `Skopiowano ${lines.length} nazw plików.`;
      bannerErr = false;
      void render();
    };

    container.querySelectorAll<HTMLButtonElement>('[data-copy-sel-lines]').forEach((btn) => {
      btn.addEventListener('click', () => void copyNames(Number(btn.dataset.copySelLines), false));
    });
    container.querySelectorAll<HTMLButtonElement>('[data-copy-sel-base]').forEach((btn) => {
      btn.addEventListener('click', () => void copyNames(Number(btn.dataset.copySelBase), true));
    });
  };

  const bindPhotosEvents = (decodedPhotos: DecodedAdminPhoto[]): void => {
    container.querySelectorAll<HTMLInputElement>('[data-photo-check]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const id = Number(cb.dataset.photoCheck);
        if (cb.checked) selectedPhotoIds.add(id);
        else selectedPhotoIds.delete(id);
        void render();
      });
    });

    container.querySelector('#select-all-photos')?.addEventListener('click', () => {
      decodedPhotos.forEach((p) => selectedPhotoIds.add(p.id));
      void render();
    });
    container.querySelector('#clear-selected-photos')?.addEventListener('click', () => {
      selectedPhotoIds.clear();
      void render();
    });

    container.querySelector('#bulk-delete-btn')?.addEventListener('click', async () => {
      const ids = Array.from(selectedPhotoIds);
      if (ids.length === 0) return;
      if (!confirm(`Usunąć trwale ${ids.length} zaznaczonych zdjęć?`)) return;
      try {
        const res = await api.bulkDeletePhotos(albumId, ids);
        selectedPhotoIds.clear();
        await refreshData();
        bannerMsg = `Usunięto ${res.deletedCount} zdjęć.`;
        bannerErr = false;
        void render();
      } catch (err) {
        bannerMsg = err instanceof ApiClientError ? err.message : 'Błąd usuwania zbiorczego.';
        bannerErr = true;
        void render();
      }
    });

    container.querySelectorAll<HTMLButtonElement>('[data-del-photo]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.delPhoto);
        if (!confirm('Usunąć to zdjęcie z albumu?')) return;
        try {
          await api.deletePhoto(id);
          selectedPhotoIds.delete(id);
          await refreshData();
          bannerMsg = 'Usunięto zdjęcie.';
          bannerErr = false;
          void render();
        } catch (err) {
          bannerMsg = err instanceof ApiClientError ? err.message : 'Błąd usuwania zdjęcia.';
          bannerErr = true;
          void render();
        }
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-set-cover]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.setCover);
        try {
          const res = await api.updateAlbum(albumId, { coverPhotoId: id });
          album = res.album;
          bannerMsg = 'Zmieniono okładkę albumu.';
          bannerErr = false;
          void render();
        } catch (err) {
          bannerMsg = err instanceof ApiClientError ? err.message : 'Błąd ustawiania okładki.';
          bannerErr = true;
          void render();
        }
      });
    });
  };

  const addFilesToQueue = (files: FileList | File[]): void => {
    const allowedExt = /\.(jpe?g|png|gif|webp|arw)$/i;
    const existing = new Set(uploadQueue.map((q) => `${q.file.name}:${q.file.size}`));
    let rejected = 0;

    for (const file of Array.from(files)) {
      if (!allowedExt.test(file.name)) {
        rejected++;
        continue;
      }
      const sig = `${file.name}:${file.size}`;
      if (existing.has(sig)) continue;
      existing.add(sig);
      uploadQueue.push({
        id: `${file.name}:${file.size}:${Math.random().toString(36).slice(2)}`,
        file,
        status: 'pending',
      });
    }

    if (rejected > 0) {
      bannerMsg = `Pominięto ${rejected} plików o nieobsługiwanym formacie.`;
      bannerErr = true;
    }
    void render();
  };

  const runQueue = async (onlyErrors: boolean): Promise<void> => {
    const keyInput = container.querySelector<HTMLInputElement>('#upload-key-input');
    const maxEdgeInput = container.querySelector<HTMLInputElement>('#upload-max-edge');
    const qualityInput = container.querySelector<HTMLInputElement>('#upload-quality');

    const maxEdge = Math.max(600, Math.min(6000, Number(maxEdgeInput?.value ?? 2048) || 2048));
    const quality = Math.max(0.4, Math.min(1, (Number(qualityInput?.value ?? 85) || 85) / 100));

    let keyInfo: AlbumKeyInfo;
    try {
      const rawInput = keyInput?.value.trim() ?? '';
      keyInfo = rawInput ? await parseAndCanonicalizeKey(rawInput) : await generateAlbumKey();
      if (album.encryptionKeyHash && keyInfo.hash !== album.encryptionKeyHash) {
        throw new Error('Podany klucz nie zgadza się z kluczem szyfrującym przypisanym do tego albumu.');
      }
      await api.saveVaultKey(keyInfo.base64);
      activeKey = keyInfo;
    } catch (err) {
      bannerMsg = err instanceof Error ? err.message : 'Nieprawidłowy klucz szyfrujący.';
      bannerErr = true;
      void render();
      return;
    }

    const targets = uploadQueue.filter((item) => (onlyErrors ? item.status === 'error' : item.status === 'pending'));
    if (targets.length === 0) return;

    isUploading = true;
    bannerMsg = '';
    bannerErr = false;
    void render();

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < targets.length) {
        const item = targets[cursor++];
        item.status = 'processing';
        item.error = undefined;
        try {
          const { mainBlob, thumbBlob, takenAt } = await processImageForUpload(item.file, maxEdge, quality);
          const [mainPlain, thumbPlain] = await Promise.all([
            mainBlob.arrayBuffer().then((b) => new Uint8Array(b)),
            thumbBlob.arrayBuffer().then((b) => new Uint8Array(b)),
          ]);
          const [mainEnc, thumbEnc, metaEnc] = await Promise.all([
            encryptBytes(mainPlain, keyInfo.cryptoKey),
            encryptBytes(thumbPlain, keyInfo.cryptoKey),
            encryptMeta(
              {
                originalName: item.file.name,
                takenAt,
                tags: [],
                caption: '',
                quality: null,
                group: null,
              },
              keyInfo.cryptoKey
            ),
          ]);

          const fd = new FormData();
          fd.append('main', new Blob([new Uint8Array(mainEnc)], { type: 'application/octet-stream' }), 'main.enc');
          fd.append('thumb', new Blob([new Uint8Array(thumbEnc)], { type: 'application/octet-stream' }), 'thumb.enc');
          fd.append('encrypted_meta', metaEnc);
          fd.append('encryption_key_hash', keyInfo.hash);
          fd.append('taken_at', takenAt);

          await api.uploadPhoto(albumId, fd);
          item.status = 'done';
        } catch (err) {
          item.status = 'error';
          item.error = err instanceof Error ? err.message : 'Błąd wysyłania.';
        }
      }
    };

    await Promise.all([worker(), worker(), worker()]);

    isUploading = false;
    await refreshData();
    const okCount = targets.filter((t) => t.status === 'done').length;
    const errCount = targets.filter((t) => t.status === 'error').length;
    bannerMsg =
      errCount === 0
        ? `Pomyślnie zaszyfrowano i wysłano ${okCount} zdjęć.`
        : `Wysłano ${okCount} zdjęć, błędów: ${errCount}. Możesz ponowić nieudane pliki.`;
    bannerErr = errCount > 0;
    void render();
  };

  const bindUploadEvents = (): void => {
    const fileInput = container.querySelector<HTMLInputElement>('#upload-file-input');
    const dropzone = container.querySelector<HTMLDivElement>('#upload-dropzone');

    container.querySelector('#pick-files-btn')?.addEventListener('click', () => fileInput?.click());

    fileInput?.addEventListener('change', () => {
      if (fileInput.files && fileInput.files.length > 0) {
        addFilesToQueue(fileInput.files);
      }
      fileInput.value = '';
    });

    dropzone?.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('border-neutral-900', 'bg-neutral-50');
    });
    dropzone?.addEventListener('dragleave', () => {
      dropzone.classList.remove('border-neutral-900', 'bg-neutral-50');
    });
    dropzone?.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('border-neutral-900', 'bg-neutral-50');
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        addFilesToQueue(e.dataTransfer.files);
      }
    });

    container.querySelector('#gen-new-key-btn')?.addEventListener('click', async () => {
      const info = await generateAlbumKey();
      const input = container.querySelector<HTMLInputElement>('#upload-key-input');
      if (input) input.value = info.base64;
    });

    container.querySelectorAll<HTMLButtonElement>('[data-remove-q]').forEach((btn) => {
      btn.addEventListener('click', () => {
        uploadQueue = uploadQueue.filter((q) => q.id !== btn.dataset.removeQ);
        void render();
      });
    });

    container.querySelector('#clear-queue-btn')?.addEventListener('click', () => {
      uploadQueue = [];
      void render();
    });

    container.querySelector('#start-upload-btn')?.addEventListener('click', () => void runQueue(false));
    container.querySelector('#retry-failed-btn')?.addEventListener('click', () => void runQueue(true));
  };

  if (!album.encryptionKeyHash && !activeKey) {
    activeKey = await generateAlbumKey();
  }

  await render();

  return () => {
    observers.forEach((o) => o.disconnect());
    pool.dispose();
    void navigate;
  };
}
