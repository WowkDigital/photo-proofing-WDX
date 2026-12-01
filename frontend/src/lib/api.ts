export interface SystemStatus {
  installed: boolean;
  phpVersion: string;
  version: string;
}

export interface AuthMe {
  authenticated: boolean;
  csrfToken: string;
  hasVaultKey: boolean;
}

export type AlbumSortMode = 'name_asc' | 'date_asc' | 'date_desc';

export interface AdminAlbum {
  id: number;
  slug: string;
  internalName: string;
  publicTitle: string;
  encryptionKeyHash: string | null;
  workerWrappedKey: string | null;
  hasPassword: boolean;
  isSensitive: boolean;
  allowZipDownload: boolean;
  sortMode?: AlbumSortMode;
  coverPhotoId: number | null;
  explicitCoverPhotoId: number | null;
  photoCount: number;
  selectionCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ContactLinks {
  telegram: string | null;
  whatsapp: string | null;
  instagram: string | null;
  facebook: string | null;
  signal: string | null;
}

export interface PublicAlbumResponse {
  album: {
    slug: string;
    publicTitle: string;
    requiresPassword: boolean;
    isUnlocked: boolean;
    encryptionKeyHash: string | null;
    coverPhotoId: number | null;
    photoCount: number | null;
    allowZipDownload?: boolean;
    sortMode?: AlbumSortMode;
  };
  contactLinks: ContactLinks;
}

export interface AdminPhoto {
  id: number;
  albumId: number;
  storageName: string;
  encryptedMeta: string;
  sortOrder: number;
  fileSizeFull: number;
  fileSizeThumb: number;
  takenAt: string | null;
  metaVersion: number;
  aiStatus: 'pending' | 'processing' | 'done' | 'failed';
  aiClaimedAt: string | null;
  aiError: string | null;
  createdAt: string;
}

export interface PublicPhoto {
  id: number;
  storageName: string;
  encryptedMeta: string;
  sortOrder: number;
  takenAt: string | null;
  metaVersion: number;
}

export interface ThumbBundleManifestItem {
  hash: string;
  photoIds: number[];
  count: number;
}

export interface SelectionItemRecord {
  photoId: number;
  storageName: string;
  originalName: string;
  note: string;
}

export interface SelectionRecord {
  id: number;
  albumId: number;
  albumSlug: string;
  albumInternalName: string;
  encryptionKeyHash: string | null;
  client: {
    name: string;
    email: string;
    phone: string;
    telegram: string;
    instagram: string;
    facebook: string;
    notes: string;
  };
  status: 'new' | 'processing' | 'completed';
  telegramNotified: boolean;
  createdAt: string;
  items: SelectionItemRecord[];
}

export interface ApiTokenRecord {
  id: number;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface SettingsView {
  galleryTitle: string;
  contactTelegram: string;
  contactWhatsapp: string;
  contactInstagram: string;
  contactFacebook: string;
  contactSignal: string;
  telegramBotEnabled: boolean;
  telegramBotToken: string;
  telegramChatId: string;
  litespeedInternalPrefix: string;
  aiWorkerPublicKey: string;
  aiWebhookUrl: string;
  aiWebhookSecret: string;
  aiDefaultQualityThreshold: number;
}

export interface DiagnosticsData {
  phpVersion: string;
  ini: {
    uploadMaxFilesize: string;
    postMaxSize: string;
    memoryLimit: string;
    maxFileUploads: string;
  };
  extensions: Record<string, boolean>;
  writableDirs: Record<string, boolean>;
  sqlite: {
    journalMode: string;
    integrityCheck: string;
    dbSizeBytes: number;
  };
  counts: {
    albums: number;
    photos: number;
    selections: number;
    apiTokens: number;
    vaultKeys: number;
  };
  recentLogs: Array<{
    id: number;
    level: string;
    event: string;
    actor: string;
    details: string | null;
    ip_address: string;
    created_at: string;
  }>;
}

export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

let csrfToken = '';

export function setCsrfToken(token: string): void {
  csrfToken = token;
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers ?? {});

  if (csrfToken && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    headers.set('X-CSRF-Token', csrfToken);
  }

  let body = init.body;
  if (body !== undefined && typeof body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, {
    ...init,
    method,
    headers,
    credentials: 'same-origin',
  });

  const text = await res.text();
  let data: unknown = null;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new ApiClientError(res.status, 'INVALID_RESPONSE', 'Serwer zwrócił nieprawidłową odpowiedź.');
    }
  }

  if (!res.ok) {
    const errObj = (data as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiClientError(
      res.status,
      errObj?.code ?? 'HTTP_ERROR',
      errObj?.message ?? `Błąd HTTP ${res.status}`
    );
  }

  if (data && typeof data === 'object' && 'csrfToken' in data && typeof (data as { csrfToken: unknown }).csrfToken === 'string') {
    csrfToken = (data as { csrfToken: string }).csrfToken;
  }

  return data as T;
}

export async function apiFetchBinary(path: string): Promise<Uint8Array> {
  const res = await fetch(path, { credentials: 'same-origin' });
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
  return new Uint8Array(await res.arrayBuffer());
}

export const api = {
  getStatus: () => apiFetch<SystemStatus>('/api/v1/system/status'),
  setup: (payload: Record<string, unknown>) =>
    apiFetch<{ installed: boolean; galleryTitle: string }>('/api/v1/system/setup', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  authMe: () => apiFetch<AuthMe>('/api/v1/auth/me'),
  login: (password: string) =>
    apiFetch<AuthMe>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),
  logout: () =>
    apiFetch<AuthMe>('/api/v1/auth/logout', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  listAlbums: () => apiFetch<{ albums: AdminAlbum[] }>('/api/v1/albums'),
  getAlbum: (id: number) => apiFetch<{ album: AdminAlbum }>(`/api/v1/albums/${id}`),
  createAlbum: (payload: {
    internalName?: string;
    publicTitle: string;
    password?: string | null;
    isSensitive?: boolean;
    allowZipDownload?: boolean;
    sortMode?: AlbumSortMode;
  }) =>
    apiFetch<{ album: AdminAlbum }>('/api/v1/albums', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateAlbum: (
    id: number,
    payload: {
      internalName?: string;
      publicTitle?: string;
      password?: string | null;
      coverPhotoId?: number | null;
      isSensitive?: boolean;
      allowZipDownload?: boolean;
      sortMode?: AlbumSortMode;
      workerWrappedKey?: string | null;
    }
  ) =>
    apiFetch<{ album: AdminAlbum }>(`/api/v1/albums/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteAlbum: (id: number) =>
    apiFetch<{ deleted: boolean }>(`/api/v1/albums/${id}`, {
      method: 'DELETE',
    }),

  listAlbumPhotos: (albumId: number) =>
    apiFetch<{ photos: AdminPhoto[]; thumbBundles: ThumbBundleManifestItem[] }>(`/api/v1/albums/${albumId}/photos`),
  uploadPhoto: (albumId: number, formData: FormData) =>
    apiFetch<{ photo: AdminPhoto }>(`/api/v1/albums/${albumId}/photos`, {
      method: 'POST',
      body: formData,
    }),
  updatePhotoMeta: (
    photoId: number,
    payload: { encryptedMeta: string; aiStatus?: 'pending' | 'processing' | 'done' | 'failed'; aiError?: string | null }
  ) =>
    apiFetch<{ photo: AdminPhoto }>(`/api/v1/photos/${photoId}/meta`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  notifyWorker: (albumId: number) =>
    apiFetch<{ albumId: number; pendingCount: number; webhook: { sent: boolean; statusCode: number | null; error: string | null } }>(
      `/api/v1/albums/${albumId}/notify-worker`,
      { method: 'POST', body: JSON.stringify({}) }
    ),
  deletePhoto: (photoId: number) =>
    apiFetch<{ deleted: boolean }>(`/api/v1/photos/${photoId}`, {
      method: 'DELETE',
    }),
  bulkDeletePhotos: (albumId: number, photoIds: number[]) =>
    apiFetch<{ deletedCount: number }>(`/api/v1/albums/${albumId}/photos/bulk-delete`, {
      method: 'POST',
      body: JSON.stringify({ photoIds }),
    }),

  getVault: () => apiFetch<{ keys: Record<string, string> }>('/api/v1/vault'),
  saveVaultKey: (key: string) =>
    apiFetch<{ keyHash: string; key: string }>('/api/v1/vault', {
      method: 'POST',
      body: JSON.stringify({ key }),
    }),
  deleteVaultKey: (keyHash: string) =>
    apiFetch<{ deleted: boolean }>(`/api/v1/vault/${encodeURIComponent(keyHash)}`, {
      method: 'DELETE',
    }),

  listSelections: (albumId?: number) =>
    apiFetch<{ selections: SelectionRecord[] }>(
      albumId ? `/api/v1/selections?album_id=${albumId}` : '/api/v1/selections'
    ),
  updateSelectionStatus: (id: number, status: 'new' | 'processing' | 'completed') =>
    apiFetch<{ id: number; status: string }>(`/api/v1/selections/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),
  deleteSelection: (id: number) =>
    apiFetch<{ deleted: boolean }>(`/api/v1/selections/${id}`, {
      method: 'DELETE',
    }),

  listTokens: () => apiFetch<{ tokens: ApiTokenRecord[]; allowedScopes: string[] }>('/api/v1/tokens'),
  createToken: (payload: { name: string; scopes: string[]; expiresAt?: string | null }) =>
    apiFetch<ApiTokenRecord & { token: string }>('/api/v1/tokens', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  revokeToken: (id: number) =>
    apiFetch<{ revoked: boolean }>(`/api/v1/tokens/${id}`, {
      method: 'DELETE',
    }),

  getSettings: () => apiFetch<{ settings: SettingsView }>('/api/v1/settings'),
  updateSettings: (payload: SettingsView) =>
    apiFetch<{ settings: SettingsView }>('/api/v1/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  changePassword: (currentPassword: string, newPassword: string) =>
    apiFetch<{ passwordUpdated: boolean }>('/api/v1/settings/password', {
      method: 'PUT',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  getDiagnostics: () => apiFetch<DiagnosticsData>('/api/v1/diagnostics'),
  runDiagnosticsTest: () =>
    apiFetch<{ dbWrite: boolean; storageWrite: boolean }>('/api/v1/diagnostics/test', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getPublicAlbum: (slug: string) =>
    apiFetch<PublicAlbumResponse>(`/api/v1/public/albums/${encodeURIComponent(slug)}`),
  unlockPublicAlbum: (slug: string, password: string) =>
    apiFetch<{ unlocked: boolean }>(`/api/v1/public/albums/${encodeURIComponent(slug)}/unlock`, {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),
  listPublicPhotos: (slug: string) =>
    apiFetch<{ photos: PublicPhoto[]; thumbBundles: ThumbBundleManifestItem[] }>(
      `/api/v1/public/albums/${encodeURIComponent(slug)}/photos`
    ),
  submitPublicSelection: (
    slug: string,
    payload: {
      client: {
        name: string;
        email: string;
        phone: string;
        telegram: string;
        instagram: string;
        facebook: string;
        notes: string;
      };
      items: Array<{ photoId: number; originalName: string; note: string }>;
    }
  ) =>
    apiFetch<{ selection: { id: number; status: string; itemCount: number; telegramNotified: boolean; createdAt: string } }>(
      `/api/v1/public/albums/${encodeURIComponent(slug)}/selections`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
};
