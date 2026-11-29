export interface DraftData {
  selectedIds: number[];
  notes: Record<number, string>;
  client: {
    name: string;
    email: string;
    phone: string;
    telegram: string;
    instagram: string;
    facebook: string;
    notes: string;
  };
}

const emptyDraft = (): DraftData => ({
  selectedIds: [],
  notes: {},
  client: {
    name: '',
    email: '',
    phone: '',
    telegram: '',
    instagram: '',
    facebook: '',
    notes: '',
  },
});

function storageKey(slug: string): string {
  return `pp_v2_draft:${slug}`;
}

export function loadDraft(slug: string): DraftData {
  try {
    const raw = localStorage.getItem(storageKey(slug));
    if (!raw) return emptyDraft();
    const parsed = JSON.parse(raw) as Partial<DraftData>;
    const base = emptyDraft();
    return {
      selectedIds: Array.isArray(parsed.selectedIds)
        ? parsed.selectedIds.filter((x): x is number => typeof x === 'number' && Number.isInteger(x) && x > 0)
        : [],
      notes:
        parsed.notes && typeof parsed.notes === 'object'
          ? Object.fromEntries(
              Object.entries(parsed.notes).filter(([, v]) => typeof v === 'string')
            )
          : {},
      client: {
        ...base.client,
        ...(parsed.client && typeof parsed.client === 'object' ? parsed.client : {}),
      },
    };
  } catch {
    return emptyDraft();
  }
}

export function saveDraft(slug: string, draft: DraftData): void {
  try {
    localStorage.setItem(storageKey(slug), JSON.stringify(draft));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearDraft(slug: string): void {
  try {
    localStorage.removeItem(storageKey(slug));
  } catch {
    // Ignore
  }
}
