import type { AlbumSortMode } from './api';

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

export function compareNaturalNames(a: string, b: string): number {
  return naturalCollator.compare(a, b);
}

export interface SortablePhoto {
  id: number;
  takenAt?: string | null;
  meta: {
    originalName: string;
    takenAt: string | null;
  };
}

function parseTimestampMs(photo: SortablePhoto): number | null {
  const raw = photo.meta.takenAt || photo.takenAt || '';
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function sortPhotos<T extends SortablePhoto>(photos: T[], sortMode: AlbumSortMode = 'name_asc'): T[] {
  const copy = [...photos];
  if (sortMode === 'date_asc' || sortMode === 'date_desc') {
    const dir = sortMode === 'date_asc' ? 1 : -1;
    copy.sort((a, b) => {
      const ta = parseTimestampMs(a);
      const tb = parseTimestampMs(b);
      if (ta !== null && tb !== null && ta !== tb) {
        return (ta - tb) * dir;
      }
      if (ta !== null && tb === null) return -1;
      if (ta === null && tb !== null) return 1;
      const byName = compareNaturalNames(a.meta.originalName, b.meta.originalName);
      return byName !== 0 ? byName : a.id - b.id;
    });
    return copy;
  }

  copy.sort((a, b) => {
    const byName = compareNaturalNames(a.meta.originalName, b.meta.originalName);
    return byName !== 0 ? byName : a.id - b.id;
  });
  return copy;
}
