import { ApiClientError } from './api';

export const ENCRYPTED_CACHE_NAME = 'photo-proofing-enc-v1';

export async function fetchEncryptedCached(url: string): Promise<ArrayBuffer> {
  let cache: Cache | null = null;
  if (typeof caches !== 'undefined') {
    try {
      cache = await caches.open(ENCRYPTED_CACHE_NAME);
      const cached = await cache.match(url);
      if (cached && cached.ok) {
        return await cached.arrayBuffer();
      }
    } catch {
      cache = null;
    }
  }

  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) {
    let message = `Błąd pobierania pliku (${res.status})`;
    let code = 'HTTP_ERROR';
    try {
      const err = (await res.json()) as { error?: { code?: string; message?: string } };
      if (err.error?.message) message = err.error.message;
      if (err.error?.code) code = err.error.code;
    } catch {
      // ignore non-json error
    }
    throw new ApiClientError(res.status, code, message);
  }

  if (cache) {
    try {
      await cache.put(url, res.clone());
    } catch {
      // Ignore cache quota or storage errors; rendering must still succeed
    }
  }

  return await res.arrayBuffer();
}
