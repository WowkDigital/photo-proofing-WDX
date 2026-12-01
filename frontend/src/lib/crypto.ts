export interface PhotoMeta {
  originalName: string;
  takenAt: string | null;
  tags: string[];
  caption: string;
  quality: number | null;
  group: string | null;
  hidden?: boolean;
  aiReasons?: string[];
}

export interface AlbumKeyInfo {
  raw: Uint8Array;
  base64: string;
  hash: string;
  cryptoKey: CryptoKey;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(buf));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', toArrayBuffer(raw), { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

export async function generateAlbumKey(): Promise<AlbumKeyInfo> {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const base64 = bytesToBase64(raw);
  const hash = await sha256Hex(base64);
  const cryptoKey = await importAesKey(raw);
  return { raw, base64, hash, cryptoKey };
}

export async function parseAndCanonicalizeKey(input: string): Promise<AlbumKeyInfo> {
  let candidate = input.trim();
  if (candidate.includes('#')) {
    candidate = candidate.split('#').pop()?.trim() ?? '';
  }
  if (!candidate) {
    throw new Error('Klucz szyfrujący nie może być pusty.');
  }

  let raw: Uint8Array;
  if (/^[a-fA-F0-9]{64}$/.test(candidate)) {
    raw = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      raw[i] = parseInt(candidate.slice(i * 2, i * 2 + 2), 16);
    }
  } else {
    let b64 = candidate.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) {
      b64 += '=';
    }
    try {
      raw = base64ToBytes(b64);
    } catch {
      throw new Error('Nieprawidłowy format klucza szyfrującego.');
    }
  }

  if (raw.byteLength !== 32) {
    throw new Error('Klucz szyfrujący musi mieć dokładnie 256 bitów (32 bajty).');
  }

  const base64 = bytesToBase64(raw);
  const hash = await sha256Hex(base64);
  const cryptoKey = await importAesKey(raw);
  return { raw, base64, hash, cryptoKey };
}

export async function encryptBytes(plain: Uint8Array, key: CryptoKey): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(plain)
  );
  const out = new Uint8Array(12 + cipher.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(cipher), 12);
  return out;
}

export async function decryptBytes(encrypted: Uint8Array, key: CryptoKey): Promise<Uint8Array> {
  if (encrypted.byteLength < 28) {
    throw new Error('Uszkodzone lub zbyt krótkie dane zaszyfrowane.');
  }
  const iv = encrypted.subarray(0, 12);
  const cipher = encrypted.subarray(12);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(cipher)
  );
  return new Uint8Array(plain);
}

export async function encryptMeta(meta: PhotoMeta, key: CryptoKey): Promise<string> {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(meta));
  const enc = await encryptBytes(jsonBytes, key);
  return bytesToBase64(enc);
}

export async function decryptMeta(encryptedMetaB64: string, key: CryptoKey): Promise<PhotoMeta> {
  const bytes = base64ToBytes(encryptedMetaB64);
  const plain = await decryptBytes(bytes, key);
  const parsed = JSON.parse(new TextDecoder().decode(plain)) as Partial<PhotoMeta>;
  return {
    originalName: typeof parsed.originalName === 'string' ? parsed.originalName : 'zdjecie.jpg',
    takenAt: typeof parsed.takenAt === 'string' ? parsed.takenAt : null,
    tags: Array.isArray(parsed.tags) ? parsed.tags.filter((t): t is string => typeof t === 'string') : [],
    caption: typeof parsed.caption === 'string' ? parsed.caption : '',
    quality: typeof parsed.quality === 'number' ? parsed.quality : null,
    group: typeof parsed.group === 'string' ? parsed.group : null,
    hidden: typeof parsed.hidden === 'boolean' ? parsed.hidden : false,
    aiReasons: Array.isArray(parsed.aiReasons) ? parsed.aiReasons.filter((r): r is string => typeof r === 'string') : [],
  };
}

export async function wrapAlbumKeyForWorker(albumKeyBase64: string, workerPublicKeyPem: string): Promise<string> {
  const cleanPem = workerPublicKeyPem
    .replace(/-----BEGIN PUBLIC KEY-----/g, '')
    .replace(/-----END PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '');
  if (!cleanPem) {
    throw new Error('Pusty klucz publiczny workera AI.');
  }
  const spkiBytes = base64ToBytes(cleanPem);
  const rsaKey = await crypto.subtle.importKey(
    'spki',
    toArrayBuffer(spkiBytes),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt']
  );
  const payload = new TextEncoder().encode(albumKeyBase64);
  const encrypted = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, rsaKey, toArrayBuffer(payload));
  return bytesToBase64(new Uint8Array(encrypted));
}

function findJpegInArw(buffer: ArrayBuffer): { blob: Blob; orientation: number } | null {
  const view = new DataView(buffer);
  if (view.byteLength < 12) return null;
  const endian = view.getUint16(0, false);
  const le = endian === 0x4949;
  if (!le && endian !== 0x4d4d) return null;

  const visited = new Set<number>();
  let bestOffset = 0;
  let bestLength = 0;
  let orientation = 1;

  const scanIfd = (offset: number, depth: number): void => {
    if (depth > 4 || offset <= 0 || offset + 2 > view.byteLength || visited.has(offset)) return;
    visited.add(offset);
    const count = view.getUint16(offset, le);
    let jpgOff = 0;
    let jpgLen = 0;

    for (let i = 0; i < count; i++) {
      const entry = offset + 2 + i * 12;
      if (entry + 12 > view.byteLength) break;
      const tag = view.getUint16(entry, le);
      if (tag === 0x0112) {
        const orient = view.getUint16(entry + 8, le);
        if (orient >= 2 && orient <= 8 && orientation === 1) {
          orientation = orient;
        }
        continue;
      }
      const val = view.getUint32(entry + 8, le);
      if (tag === 0x0201) jpgOff = val;
      if (tag === 0x0202) jpgLen = val;
      if (tag === 0x014a) scanIfd(val, depth + 1);
    }

    if (jpgOff > 0 && jpgLen > bestLength && jpgOff + jpgLen <= view.byteLength) {
      bestOffset = jpgOff;
      bestLength = jpgLen;
    }

    const nextPtr = offset + 2 + count * 12;
    if (nextPtr + 4 <= view.byteLength) {
      const nextIfd = view.getUint32(nextPtr, le);
      if (nextIfd > 0) scanIfd(nextIfd, depth + 1);
    }
  };

  scanIfd(view.getUint32(4, le), 0);
  if (bestLength > 0) {
    return {
      blob: new Blob([buffer.slice(bestOffset, bestOffset + bestLength)], { type: 'image/jpeg' }),
      orientation,
    };
  }
  return null;
}

export async function readExifDate(file: File): Promise<string> {
  try {
    const slice = await file.slice(0, 65536).arrayBuffer();
    const text = new TextDecoder('latin1').decode(slice);
    const m = text.match(/(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
    if (m) {
      const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
      if (!Number.isNaN(Date.parse(iso))) {
        return iso;
      }
    }
  } catch {
    // fallback below
  }
  return new Date(file.lastModified || Date.now()).toISOString();
}

async function renderScaledJpeg(
  source: Blob,
  maxEdge: number,
  quality: number,
  orientation = 1
): Promise<Blob> {
  const bitmap =
    orientation !== 1
      ? await createImageBitmap(source, { imageOrientation: 'none' })
      : await createImageBitmap(source);
  try {
    const { width, height } = bitmap;
    const longest = Math.max(width, height);
    const scale = longest > maxEdge ? maxEdge / longest : 1;
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement('canvas');
    if (orientation >= 5 && orientation <= 8) {
      canvas.width = targetH;
      canvas.height = targetW;
    } else {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Brak kontekstu Canvas 2D.');

    switch (orientation) {
      case 2:
        ctx.transform(-1, 0, 0, 1, targetW, 0);
        break;
      case 3:
        ctx.transform(-1, 0, 0, -1, targetW, targetH);
        break;
      case 4:
        ctx.transform(1, 0, 0, -1, 0, targetH);
        break;
      case 5:
        ctx.transform(0, 1, 1, 0, 0, 0);
        break;
      case 6:
        ctx.transform(0, 1, -1, 0, targetH, 0);
        break;
      case 7:
        ctx.transform(0, -1, -1, 0, targetH, targetW);
        break;
      case 8:
        ctx.transform(0, -1, 1, 0, 0, targetW);
        break;
    }

    ctx.drawImage(bitmap, 0, 0, targetW, targetH);

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('Nie udało się zakodować obrazu JPEG.'))),
        'image/jpeg',
        quality
      );
    });
  } finally {
    bitmap.close();
  }
}

export async function processImageForUpload(
  file: File,
  maxEdge: number,
  quality: number
): Promise<{ mainBlob: Blob; thumbBlob: Blob; takenAt: string }> {
  let sourceBlob: Blob = file;
  let orientation = 1;
  if (file.name.toLowerCase().endsWith('.arw')) {
    const buf = await file.arrayBuffer();
    const extracted = findJpegInArw(buf);
    if (!extracted) {
      throw new Error(`Nie udało się wyodrębnić podglądu JPEG z pliku RAW: ${file.name}`);
    }
    sourceBlob = extracted.blob;
    orientation = extracted.orientation;
  }

  const takenAt = await readExifDate(file);
  const mainBlob = await renderScaledJpeg(sourceBlob, maxEdge, quality, orientation);
  const thumbBlob = await renderScaledJpeg(sourceBlob, 400, 0.75, orientation);

  return { mainBlob, thumbBlob, takenAt };
}
