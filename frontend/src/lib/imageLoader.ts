import type { ThumbBundleManifestItem } from './api';
import { decryptBytes, type AlbumKeyInfo } from './crypto';
import { decryptBundleInWorker, decryptSingleInWorker } from './cryptoWorkerPool';
import { fetchEncryptedCached } from './encryptedCache';

const MAX_FULL_CACHE = 10;

export type DecryptionKeyInput = AlbumKeyInfo | CryptoKey;

function isAlbumKeyInfo(input: DecryptionKeyInput): input is AlbumKeyInfo {
  return typeof input === 'object' && input !== null && 'cryptoKey' in input && 'raw' in input;
}

async function decryptSingleBuffer(buf: ArrayBuffer, keyInput: DecryptionKeyInput): Promise<ArrayBuffer> {
  if (isAlbumKeyInfo(keyInput)) {
    return await decryptSingleInWorker(buf, keyInput);
  }
  const plain = await decryptBytes(new Uint8Array(buf), keyInput);
  const copy = new Uint8Array(plain.byteLength);
  copy.set(plain);
  return copy.buffer;
}

export class EncryptedImagePool {
  private readonly thumbUrls = new Map<string, string>();
  private readonly fullUrls = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly inflightBundles = new Map<string, Promise<void>>();
  private readonly thumbUrlToBundleUrl = new Map<string, string>();
  private readonly bundleThumbMap = new Map<string, Map<number, string>>();
  private readonly decodedFull = new Set<string>();

  registerThumbBundles(
    bundles: ThumbBundleManifestItem[],
    buildBundleUrl: (hash: string) => string,
    photoIdToThumbUrl: Map<number, string>
  ): void {
    this.thumbUrlToBundleUrl.clear();
    this.bundleThumbMap.clear();

    for (const bundle of bundles) {
      const bUrl = buildBundleUrl(bundle.hash);
      const idToUrl = new Map<number, string>();
      for (const photoId of bundle.photoIds) {
        const tUrl = photoIdToThumbUrl.get(photoId);
        if (tUrl) {
          idToUrl.set(photoId, tUrl);
          this.thumbUrlToBundleUrl.set(tUrl, bUrl);
        }
      }
      if (idToUrl.size > 0) {
        this.bundleThumbMap.set(bUrl, idToUrl);
      }
    }
  }

  getCachedThumb(url: string): string | null {
    return this.thumbUrls.get(url) ?? null;
  }

  getCachedFull(url: string): string | null {
    const val = this.fullUrls.get(url);
    if (!val) return null;
    // Refresh LRU order
    this.fullUrls.delete(url);
    this.fullUrls.set(url, val);
    return val;
  }

  async loadBundle(bundleUrl: string, keyInput: DecryptionKeyInput): Promise<void> {
    if (!isAlbumKeyInfo(keyInput)) {
      return;
    }

    const idToUrl = this.bundleThumbMap.get(bundleUrl);
    if (idToUrl) {
      let allCached = true;
      for (const tUrl of idToUrl.values()) {
        if (!this.thumbUrls.has(tUrl)) {
          allCached = false;
          break;
        }
      }
      if (allCached) return;
    }

    const pending = this.inflightBundles.get(bundleUrl);
    if (pending) return await pending;

    const job = (async () => {
      const buf = await fetchEncryptedCached(bundleUrl);
      const items = await decryptBundleInWorker(buf, keyInput);
      const map = this.bundleThumbMap.get(bundleUrl);
      if (!map) return;

      for (const item of items) {
        const tUrl = map.get(item.photoId);
        if (!tUrl || this.thumbUrls.has(tUrl)) continue;
        const objUrl = URL.createObjectURL(new Blob([item.buffer], { type: 'image/jpeg' }));
        this.thumbUrls.set(tUrl, objUrl);
      }
    })();

    this.inflightBundles.set(bundleUrl, job);
    try {
      await job;
    } finally {
      this.inflightBundles.delete(bundleUrl);
    }
  }

  async loadThumb(url: string, keyInput: DecryptionKeyInput): Promise<string> {
    const existing = this.thumbUrls.get(url);
    if (existing) return existing;

    const bundleUrl = this.thumbUrlToBundleUrl.get(url);
    if (bundleUrl && isAlbumKeyInfo(keyInput)) {
      try {
        await this.loadBundle(bundleUrl, keyInput);
        const fromBundle = this.thumbUrls.get(url);
        if (fromBundle) return fromBundle;
      } catch {
        // Fallback to single thumbnail fetch below
      }
    }

    const pending = this.inflight.get(url);
    if (pending) return pending;

    const job = (async () => {
      const encBuf = await fetchEncryptedCached(url);
      const plainBuf = await decryptSingleBuffer(encBuf, keyInput);
      const objUrl = URL.createObjectURL(new Blob([plainBuf], { type: 'image/jpeg' }));
      this.thumbUrls.set(url, objUrl);
      return objUrl;
    })();

    this.inflight.set(url, job);
    try {
      return await job;
    } finally {
      this.inflight.delete(url);
    }
  }

  async loadFull(
    url: string,
    keyInput: DecryptionKeyInput,
    protectedUrls?: Set<string>
  ): Promise<string> {
    const existing = this.getCachedFull(url);
    if (existing) return existing;

    const pending = this.inflight.get(url);
    if (pending) return pending;

    const job = (async () => {
      const encBuf = await fetchEncryptedCached(url);
      const plainBuf = await decryptSingleBuffer(encBuf, keyInput);
      const objUrl = URL.createObjectURL(new Blob([plainBuf], { type: 'image/jpeg' }));

      if (this.fullUrls.size >= MAX_FULL_CACHE) {
        for (const [oldKey, oldUrl] of this.fullUrls.entries()) {
          if (protectedUrls?.has(oldKey) || protectedUrls?.has(oldUrl)) {
            continue;
          }
          this.fullUrls.delete(oldKey);
          this.decodedFull.delete(oldKey);
          URL.revokeObjectURL(oldUrl);
          break;
        }
      }

      this.fullUrls.set(url, objUrl);
      return objUrl;
    })();

    this.inflight.set(url, job);
    try {
      return await job;
    } finally {
      this.inflight.delete(url);
    }
  }

  async preloadFull(
    url: string,
    keyInput: DecryptionKeyInput,
    protectedUrls?: Set<string>
  ): Promise<void> {
    const blobUrl = await this.loadFull(url, keyInput, protectedUrls);
    if (this.decodedFull.has(url)) return;
    this.decodedFull.add(url);
    const img = new Image();
    img.src = blobUrl;
    await img.decode().catch(() => {});
  }

  clearFull(): void {
    for (const url of this.fullUrls.values()) {
      URL.revokeObjectURL(url);
    }
    this.fullUrls.clear();
    this.decodedFull.clear();
  }

  dispose(): void {
    for (const url of this.thumbUrls.values()) {
      URL.revokeObjectURL(url);
    }
    this.thumbUrls.clear();
    this.thumbUrlToBundleUrl.clear();
    this.bundleThumbMap.clear();
    this.clearFull();
  }
}

export function observeDecryptedImages(
  root: ParentNode,
  pool: EncryptedImagePool,
  keyInput: DecryptionKeyInput
): IntersectionObserver {
  const imgs = Array.from(root.querySelectorAll<HTMLImageElement>('img[data-enc-src]'));

  const loadImg = async (img: HTMLImageElement): Promise<void> => {
    const src = img.dataset.encSrc;
    if (!src || img.dataset.loaded === '1') return;
    img.dataset.loaded = '1';

    const cached = pool.getCachedThumb(src);
    if (cached) {
      img.src = cached;
      img.classList.remove('opacity-0');
      return;
    }

    try {
      const blobUrl = await pool.loadThumb(src, keyInput);
      img.src = blobUrl;
      img.classList.remove('opacity-0');
    } catch {
      img.alt = 'Błąd deszyfrowania';
      img.classList.add('hidden');
      const fallback = img.parentElement?.querySelector('[data-enc-error]');
      fallback?.classList.remove('hidden');
    }
  };

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const img = entry.target as HTMLImageElement;
          observer.unobserve(img);
          void loadImg(img);
        }
      }
    },
    { rootMargin: '600px' }
  );

  for (const img of imgs) {
    const src = img.dataset.encSrc;
    const cached = src ? pool.getCachedThumb(src) : null;
    if (cached) {
      img.dataset.loaded = '1';
      img.src = cached;
      img.classList.remove('opacity-0');
    } else {
      observer.observe(img);
    }
  }

  return observer;
}

export function prefetchThumbBundlesInBackground(
  bundleUrls: string[],
  pool: EncryptedImagePool,
  keyInput: DecryptionKeyInput,
  concurrency = 2
): () => void {
  let cancelled = false;
  let index = 0;

  const runWorker = async (): Promise<void> => {
    while (!cancelled && index < bundleUrls.length) {
      const bundleUrl = bundleUrls[index++];
      try {
        await pool.loadBundle(bundleUrl, keyInput);
      } catch {
        // Ignore background prefetch errors; visible observer handles fallback
      }
    }
  };

  const timer = window.setTimeout(() => {
    if (cancelled) return;
    for (let w = 0; w < concurrency; w++) {
      void runWorker();
    }
  }, 100);

  return () => {
    cancelled = true;
    window.clearTimeout(timer);
  };
}

export function prefetchThumbsInBackground(
  urls: string[],
  pool: EncryptedImagePool,
  keyInput: DecryptionKeyInput,
  concurrency = 3
): () => void {
  let cancelled = false;
  let index = 0;

  const runWorker = async (): Promise<void> => {
    while (!cancelled && index < urls.length) {
      const url = urls[index++];
      if (pool.getCachedThumb(url)) continue;
      try {
        await pool.loadThumb(url, keyInput);
      } catch {
        // Ignore background prefetch errors; visible observer handles fallback
      }
    }
  };

  const timer = window.setTimeout(() => {
    if (cancelled) return;
    for (let w = 0; w < concurrency; w++) {
      void runWorker();
    }
  }, 150);

  return () => {
    cancelled = true;
    window.clearTimeout(timer);
  };
}
