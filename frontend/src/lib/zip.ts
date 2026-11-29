import JSZip from 'jszip';
import { decryptBytes } from './crypto';

export interface ZipPhotoInput {
  id: number;
  originalName: string;
  storageName: string;
}

function toJpgFilename(name: string): string {
  const base = name.replace(/\.[^/.]+$/, '') || 'zdjecie';
  return `${base}.jpg`;
}

export async function downloadSelectionZip(
  photos: ZipPhotoInput[],
  fetchEncryptedFull: (photoId: number) => Promise<Uint8Array>,
  cryptoKey: CryptoKey,
  zipFilename: string,
  onProgress?: (done: number, total: number) => void
): Promise<{ added: number; failed: string[] }> {
  const zip = new JSZip();
  const usedNames = new Map<string, number>();
  const failed: string[] = [];
  let added = 0;

  for (let i = 0; i < photos.length; i++) {
    const photo = photos[i];
    const displayName = photo.originalName || photo.storageName;
    try {
      const encrypted = await fetchEncryptedFull(photo.id);
      const plain = await decryptBytes(encrypted, cryptoKey);
      let candidate = toJpgFilename(displayName);
      const count = usedNames.get(candidate.toLowerCase()) ?? 0;
      usedNames.set(candidate.toLowerCase(), count + 1);
      if (count > 0) {
        const dot = candidate.lastIndexOf('.');
        candidate = `${candidate.slice(0, dot)} (${count + 1})${candidate.slice(dot)}`;
      }
      zip.file(candidate, plain);
      added++;
    } catch {
      failed.push(displayName);
    }
    onProgress?.(i + 1, photos.length);
  }

  if (added === 0) {
    return { added: 0, failed };
  }

  const blob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = zipFilename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);

  return { added, failed };
}
