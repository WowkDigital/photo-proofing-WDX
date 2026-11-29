import { decryptBytes, type AlbumKeyInfo } from './crypto';

interface PendingTask {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  ready: Promise<void>;
  activeCount: number;
  sentKeys: Set<string>;
}

interface WorkerResponse {
  type?: string;
  id?: number;
  ok?: boolean;
  buffer?: ArrayBuffer;
  items?: Array<{ photoId: number; buffer: ArrayBuffer }>;
  error?: string;
}

const POOL_SIZE = Math.min(4, Math.max(2, (typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 2) || 2));

const slots: WorkerSlot[] = [];
const pending = new Map<number, PendingTask>();
let nextTaskId = 1;
let rrIndex = 0;
let workersDisabled = typeof Worker === 'undefined';

function spawnSlot(): WorkerSlot | null {
  if (workersDisabled) return null;

  try {
    const worker = new Worker(new URL('./crypto.worker.ts', import.meta.url), { type: 'module' });
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let isReady = false;

    const slot: WorkerSlot = {
      worker,
      ready,
      activeCount: 0,
      sentKeys: new Set<string>(),
    };

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      if (msg.type === 'ready') {
        isReady = true;
        resolveReady();
        return;
      }
      if (typeof msg.id !== 'number') return;
      const task = pending.get(msg.id);
      if (!task) return;
      pending.delete(msg.id);
      slot.activeCount = Math.max(0, slot.activeCount - 1);

      if (msg.ok) {
        task.resolve(msg);
      } else {
        task.reject(new Error(msg.error || 'Błąd deszyfrowania w workerze.'));
      }
    };

    worker.onerror = (ev) => {
      const err = new Error(ev.message || 'Błąd ładowania Web Workera.');
      if (!isReady) {
        workersDisabled = true;
        rejectReady(err);
      }
    };

    return slot;
  } catch {
    workersDisabled = true;
    return null;
  }
}

async function acquireSlot(): Promise<WorkerSlot | null> {
  if (workersDisabled) return null;

  if (slots.length < POOL_SIZE) {
    const created = spawnSlot();
    if (!created) return null;
    slots.push(created);
  }

  // Pick least-busy slot (round-robin tie-breaker)
  let best = slots[rrIndex % slots.length];
  for (let i = 0; i < slots.length; i++) {
    const candidate = slots[(rrIndex + i) % slots.length];
    if (candidate.activeCount < best.activeCount) {
      best = candidate;
    }
  }
  rrIndex = (rrIndex + 1) % slots.length;

  try {
    await best.ready;
    return best;
  } catch {
    workersDisabled = true;
    return null;
  }
}

async function decryptBundleMainThread(buf: ArrayBuffer, key: CryptoKey): Promise<Array<{ photoId: number; buffer: ArrayBuffer }>> {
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
  const parsed = JSON.parse(headerText) as { items?: Array<{ id: number; offset: number; length: number }> };
  const items = Array.isArray(parsed.items) ? parsed.items : [];
  const out: Array<{ photoId: number; buffer: ArrayBuffer }> = [];

  for (const item of items) {
    const start = payloadStart + item.offset;
    const end = start + item.length;
    if (item.offset < 0 || item.length < 28 || end > buf.byteLength) {
      throw new Error(`Nieprawidłowy zakres bajtów dla zdjęcia #${item.id} w paczce.`);
    }
    const plain = await decryptBytes(bytes.subarray(start, end), key);
    const copy = new Uint8Array(plain.byteLength);
    copy.set(plain);
    out.push({ photoId: item.id, buffer: copy.buffer });
  }

  return out;
}

export async function decryptSingleInWorker(buffer: ArrayBuffer, keyInfo: AlbumKeyInfo): Promise<ArrayBuffer> {
  const slot = await acquireSlot();
  if (!slot) {
    const plain = await decryptBytes(new Uint8Array(buffer), keyInfo.cryptoKey);
    const copy = new Uint8Array(plain.byteLength);
    copy.set(plain);
    return copy.buffer;
  }

  const id = nextTaskId++;
  const needKey = !slot.sentKeys.has(keyInfo.hash);
  let rawKeyBuf: ArrayBuffer | undefined;
  if (needKey) {
    slot.sentKeys.add(keyInfo.hash);
    const copy = new Uint8Array(keyInfo.raw.byteLength);
    copy.set(keyInfo.raw);
    rawKeyBuf = copy.buffer;
  }

  slot.activeCount++;
  const transfer: Transferable[] = rawKeyBuf ? [rawKeyBuf, buffer] : [buffer];

  const response = await new Promise<WorkerResponse>((resolve, reject) => {
    pending.set(id, {
      resolve: (data) => resolve(data as WorkerResponse),
      reject,
    });
    slot.worker.postMessage(
      {
        type: 'decryptSingle',
        id,
        keyId: keyInfo.hash,
        rawKey: rawKeyBuf,
        buffer,
      },
      transfer
    );
  });

  if (!response.buffer) {
    throw new Error('Worker nie zwrócił odszyfrowanych danych.');
  }
  return response.buffer;
}

export async function decryptBundleInWorker(
  buffer: ArrayBuffer,
  keyInfo: AlbumKeyInfo
): Promise<Array<{ photoId: number; buffer: ArrayBuffer }>> {
  const slot = await acquireSlot();
  if (!slot) {
    return await decryptBundleMainThread(buffer, keyInfo.cryptoKey);
  }

  const id = nextTaskId++;
  const needKey = !slot.sentKeys.has(keyInfo.hash);
  let rawKeyBuf: ArrayBuffer | undefined;
  if (needKey) {
    slot.sentKeys.add(keyInfo.hash);
    const copy = new Uint8Array(keyInfo.raw.byteLength);
    copy.set(keyInfo.raw);
    rawKeyBuf = copy.buffer;
  }

  slot.activeCount++;
  const transfer: Transferable[] = rawKeyBuf ? [rawKeyBuf, buffer] : [buffer];

  const response = await new Promise<WorkerResponse>((resolve, reject) => {
    pending.set(id, {
      resolve: (data) => resolve(data as WorkerResponse),
      reject,
    });
    slot.worker.postMessage(
      {
        type: 'decryptBundle',
        id,
        keyId: keyInfo.hash,
        rawKey: rawKeyBuf,
        buffer,
      },
      transfer
    );
  });

  return response.items ?? [];
}
