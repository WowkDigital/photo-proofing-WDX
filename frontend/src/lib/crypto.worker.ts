interface DecryptSingleRequest {
  type: 'decryptSingle';
  id: number;
  keyId: string;
  rawKey?: ArrayBuffer;
  buffer: ArrayBuffer;
}

interface DecryptBundleRequest {
  type: 'decryptBundle';
  id: number;
  keyId: string;
  rawKey?: ArrayBuffer;
  buffer: ArrayBuffer;
}

type WorkerRequest = DecryptSingleRequest | DecryptBundleRequest;

interface BundleManifestJson {
  v?: number;
  items?: Array<{ id: number; offset: number; length: number }>;
}

const workerSelf = globalThis as unknown as {
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(msg: unknown, transfer?: Transferable[]): void;
};

const keyCache = new Map<string, CryptoKey>();

async function getCryptoKey(keyId: string, rawKey?: ArrayBuffer): Promise<CryptoKey> {
  const existing = keyCache.get(keyId);
  if (existing) return existing;
  if (!rawKey) {
    throw new Error('Brak klucza deszyfrowania w workerze.');
  }
  const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
  keyCache.set(keyId, key);
  return key;
}

async function decryptAesGcm(buf: ArrayBuffer, offset: number, length: number, key: CryptoKey): Promise<ArrayBuffer> {
  if (length < 28 || offset < 0 || offset + length > buf.byteLength) {
    throw new Error('Uszkodzone lub zbyt krótkie dane zaszyfrowane.');
  }
  const iv = new Uint8Array(buf, offset, 12);
  const cipher = new Uint8Array(buf, offset + 12, length - 12);
  return await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
}

workerSelf.onmessage = async (event: MessageEvent<WorkerRequest>): Promise<void> => {
  const msg = event.data;
  try {
    const key = await getCryptoKey(msg.keyId, msg.rawKey);

    if (msg.type === 'decryptSingle') {
      const plainBuf = await decryptAesGcm(msg.buffer, 0, msg.buffer.byteLength, key);
      workerSelf.postMessage({ id: msg.id, ok: true, buffer: plainBuf }, [plainBuf]);
      return;
    }

    if (msg.type === 'decryptBundle') {
      const buf = msg.buffer;
      if (buf.byteLength < 8) {
        throw new Error('Nieprawidłowa paczka miniatur (zbyt krótka).');
      }
      const bytes = new Uint8Array(buf);
      if (bytes[0] !== 0x50 || bytes[1] !== 0x50 || bytes[2] !== 0x42 || bytes[3] !== 0x31) {
        throw new Error('Nieprawidłowy nagłówek paczki miniatur (oczekiwano PPB1).');
      }
      const view = new DataView(buf);
      const headerLen = view.getUint32(4, false);
      const payloadStart = 8 + headerLen;
      if (payloadStart > buf.byteLength) {
        throw new Error('Uszkodzony nagłówek paczki miniatur.');
      }

      const headerText = new TextDecoder().decode(bytes.subarray(8, payloadStart));
      const parsed = JSON.parse(headerText) as BundleManifestJson;
      const items = Array.isArray(parsed.items) ? parsed.items : [];

      const outItems: Array<{ photoId: number; buffer: ArrayBuffer }> = [];
      const transferList: Transferable[] = [];
      const BATCH_SIZE = 12;

      for (let i = 0; i < items.length; i += BATCH_SIZE) {
        const batch = items.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(
          batch.map(async (item) => {
            const start = payloadStart + item.offset;
            if (item.offset < 0 || item.length < 28 || start + item.length > buf.byteLength) {
              throw new Error(`Nieprawidłowy zakres bajtów dla zdjęcia #${item.id} w paczce.`);
            }
            const plainBuf = await decryptAesGcm(buf, start, item.length, key);
            return { photoId: item.id, buffer: plainBuf };
          })
        );
        for (const r of results) {
          outItems.push(r);
          transferList.push(r.buffer);
        }
      }

      workerSelf.postMessage({ id: msg.id, ok: true, items: outItems }, transferList);
      return;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Błąd deszyfrowania w workerze.';
    workerSelf.postMessage({ id: msg.id, ok: false, error: message });
  }
};

workerSelf.postMessage({ type: 'ready' });
