# Photo Proofing v2 — Specyfikacja Techniczna i Architektura

## 1. Cel i Architektura Hybrydowa

Photo Proofing v2 to lekka, bezpieczna aplikacja do selekcji zdjęć (proofing) zaprojektowana z myślą o **tanim hostingu współdzielonym PHP 8.4 / LiteSpeed** oraz przyszłej integracji z **lokalnym agentem AI / serwerem MCP** na laptopie (RTX 5070 Mobile).

### Podział odpowiedzialności
1. **Serwer WWW + REST API (`v2/public/`, `v2/src/`, `v2/storage/`)**:
   - **PHP 8.4+** (czyste `strict_types=1`, bez zewnętrznych zależności Composer, własny lekki autoloader PSR-4).
   - **SQLite 3** w trybie `WAL`, z kluczami obcymi (`PRAGMA foreign_keys = ON`), `busy_timeout = 5000` i transakcjami `BEGIN IMMEDIATE`.
   - Przechowuje wyłącznie **zaszyfrowane binaria zdjęć** (`.enc`), zaszyfrowane **paczki miniatur** (`bundle_*.bin`) oraz **zaszyfrowane metadane JSON** (`encrypted_meta`).
   - Udostępnia **REST API v1** (`/api/v1/...`) obsługujące dwa tryby autoryzacji:
     - **Sesja przeglądarki + CSRF** (panel administratora i odblokowanie albumów klienta),
     - **Bearer API Tokens** (z zakresami uprawnień `scopes` dla lokalnego Companion CLI / serwera MCP).
2. **Frontend (`v2/frontend/` -> kompilowany do `v2/public/`)**:
   - **Vite + TypeScript + Tailwind CSS v4 + ikony `lucide`** budowane lokalnie do statycznych plików w `v2/public/`.
   - Hosting nie wymaga Node.js — serwuje gotowe pliki statyczne oraz `api.php`.
   - Wspólny moduł Web Crypto API (`AES-256-GCM`) + pula **Web Workerów** (`crypto.worker.ts`) i trwały cache zaszyfrowanych danych w **Cache API**.
   - Funkcje panelu i galerii: obowiązkowy tytuł publiczny albumu, opcjonalne notatki admina, opcjonalne hasło dostępu z generatorem, flaga **`sensitive`** ukrywająca wybrane albumy na liście admina, widoczne nazwy plików, trwały zapis wyboru i formularza w `localStorage` per album, komentarze/notatki per zdjęcie (wskazówki do retuszu), miniatury `object-contain` z zachowaniem proporcji, szybki Lightbox z preloadingiem do przodu oraz eksport ZIP.
3. **Lokalny Companion + AI Tagging + Serwer MCP (Faza 2/4 — laptop użytkownika)**:
   - Działa lokalnie na laptopie z **RTX 5070 Mobile**.
   - Konwertuje RAW/JPG, generuje miniatury, uruchamia lokalne modele Vision/CLIP do automatycznego tagowania/opisu zdjęć, szyfruje obrazy i JSON metadanych kluczem albumu, a następnie synchronizuje dane z serwerem PHP przez REST API v1 (`Bearer` token).

---

## 2. Schemat Bazy Danych (SQLite 3, `PRAGMA user_version = 2`)

Wszystkie znaczniki czasu zapisywane są w formacie **ISO 8601 UTC** (`YYYY-MM-DDTHH:MM:SSZ`).

- **`settings`**: `(key PK, value, updated_at)` — konfiguracja globalna (`GALLERY_TITLE`, `ADMIN_PASSWORD_HASH`, `ADMIN_AUTH_EPOCH`, `VAULT_SALT`, `CONTACT_*`, `TELEGRAM_BOT_*`, `LITESPEED_INTERNAL_PREFIX`).
- **`albums`**: `(id PK, slug UNIQUE, internal_name, public_title, encryption_key_hash NULL, password_hash NULL, cover_photo_id NULL, is_sensitive INTEGER NOT NULL DEFAULT 0, created_at, updated_at)`.
  - `slug`: 16-znakowy losowy hex (odpowiada także nazwie katalogu w `storage/photos/<slug>/`).
  - `public_title`: obowiązkowy tytuł widoczny dla klienta (`1–200` znaków).
  - `internal_name`: opcjonalne **notatki admina** (`0–2000` znaków).
  - `password_hash`: niezależne opcjonalne hasło dostępu dla klientów tego konkretnego albumu. Zmiana hasła zmienia fingerprint sesji i natychmiast cofa poprzedni dostęp klientów. Zalogowany administrator zachowuje bezpośredni podgląd.
  - `is_sensitive`: oznaczenie `0/1` — albumy z `is_sensitive = 1` są domyślnie ukryte na liście w panelu admina do czasu włączenia filtra **Pokaż sensitive**.
  - `cover_photo_id`: ID wybranego zdjęcia okładkowego (z bezpiecznym fallbackiem do pierwszego zdjęcia w albumie).
- **`photos`**: `(id PK, album_id FK->albums ON DELETE CASCADE, storage_name UNIQUE, encrypted_meta, sort_order, file_size_full, file_size_thumb, taken_at NULL, meta_version, created_at)`.
  - `storage_name`: `<16hex>.enc` w katalogu sesji:
    - `storage/photos/<slug>/full/<16hex>.enc`
    - `storage/photos/<slug>/thumbs/<16hex>.enc`
    - `storage/photos/<slug>/bundles/bundle_<16hex>.bin`
  - `encrypted_meta`: Base64(`IV || AES-GCM(UTF-8 JSON)`).
  - `meta_version`: inkrementowane przy każdej aktualizacji metadanych (np. po dodaniu tagów AI przez MCP).
- **`selections`**: `(id PK, album_id FK->albums ON DELETE CASCADE, client_name, client_email, client_phone, client_telegram, client_instagram, client_facebook, client_notes, status CHECK('new'|'processing'|'completed'), ip_address, telegram_notified, created_at)`.
- **`selection_items`**: `(id PK, selection_id FK->selections ON DELETE CASCADE, photo_id FK->photos ON DELETE CASCADE, storage_name, original_name, note, UNIQUE(selection_id, photo_id))`.
  - Przechowuje komentarz per zdjęcie (`note`).
- **`admin_vault`**: `(key_hash PK, encrypted_data, iv, tag, created_at, updated_at)` — klucze albumów zaszyfrowane kluczem pochodnym z hasła admina (PBKDF2-SHA256, 100 000 iteracji + `VAULT_SALT`, AES-256-GCM).
- **`api_tokens`**: `(id PK, name, token_prefix, token_hash UNIQUE, scopes, last_used_at NULL, expires_at NULL, revoked_at NULL, created_at)` — tokeny `Bearer` (`ppk_<48hex>`) dla MCP i narzędzi CLI.
- **`rate_limits`**: `(bucket, ip, attempts, window_start, PRIMARY KEY(bucket, ip))`.
- **`audit_logs`**: `(id PK, level, event, actor, details NULL, ip_address, created_at)`.

---

## 3. Kryptografia End-to-End (Zero-Knowledge), Metadane AI i Wydajność

### 3.1. Szyfrowanie E2E i metadane
1. **Klucz albumu**: 256-bitowy klucz losowy (32 bajty).
2. **Kanoniczny format i hash**:
   - Kanoniczna reprezentacja klucza: standardowe **Base64** 32 bajtów.
   - `encryption_key_hash`: `sha256(canonicalBase64)` (64 małe znaki hex).
   - API oraz sejf akceptują na wejściu Base64, Base64URL, 64-znakowy Hex lub pełny URL z `#klucz`, normalizując do kanonicznego Base64 przed zapisem i hashowaniem.
3. **Szyfrowanie plików i metadanych**:
   - Algorytm: **AES-256-GCM**.
   - Format binarny plików `.enc`: `[12 bajtów losowego IV] || [ciphertext + 16-bajtowy tag uwierzytelnienia]`.
   - Format `encrypted_meta`: Base64 z `[12 bajtów IV] || [AES-GCM(UTF-8 JSON)]`.
4. **Struktura odszyfrowanego JSON `encrypted_meta`** (gotowa pod lokalne AI RTX 5070):
   ```json
   {
     "originalName": "DSC01234.ARW",
     "takenAt": "2026-11-20T14:32:10Z",
     "tags": ["portret", "plener", "usmiech"],
     "caption": "Zbliżenie w złotym świetle",
     "quality": 0.94,
     "group": "ceremonia"
   }
   ```

### 3.2. Paczki miniatur (`PPB1`), Web Workery, `Cache API` i LiteSpeed Offload
1. **Paczki miniatur (`ThumbBundleService`, po 50 zdjęć)**:
   - Serwer PHP bez znajomości klucza grupuje posortowane zaszyfrowane miniatury w pliki binarne `storage/photos/<slug>/bundles/bundle_<16hex>.bin`.
   - Format binarny `PPB1`: `'PPB1'` (4 B) || `uint32BE(headerLen)` (4 B) || `headerJson` (`{"v":1,"items":[{"id":1,"offset":0,"length":...}]}`) || sklejone bajty `.enc`.
   - Hash paczki jest deterministyczny z listy `(photoId:storageName)` danego chunka; po dodaniu/usunięciu zdjęcia przeliczany jest wyłącznie zmieniony chunk, a stare paczki są usuwane z dysku.
2. **Równoległość sesji i nagłówki cache**:
   - Dla albumów bez hasła endpointy plików i paczek nie wywołują `session_start()` (brak blokady pliku sesji i brak nagłówka `Set-Cookie`).
   - Dla albumów chronionych hasłem i żądań admina PHP wywołuje `session_write_close()` natychmiast po weryfikacji dostępu.
   - Zasoby binarne zwracają `Cache-Control: private, max-age=31536000, immutable` oraz `ETag` (`304 Not Modified`).
3. **LiteSpeed Offload (`X-LiteSpeed-Location`)**:
   - Gdy skonfigurowano `LITESPEED_INTERNAL_PREFIX` w ustawieniach (lub env `PROOFING_LITESPEED_INTERNAL_PREFIX`) poza trybem `cli-server`, PHP po autoryzacji wysyła `X-LiteSpeed-Location: <prefix>/<slug>/<full|thumbs|bundles>/<file>` bez treści ciała, oddając transfer serwerowi LiteSpeed. W środowiskach Apache i `php -S` działa automatyczny fallback do `readfile()`.
4. **Frontend — Web Workery, `Cache API` i Lightbox**:
   - `encryptedCache.ts` buforuje pobrane **zaszyfrowane** paczki `PPB1` oraz pełne pliki `.enc` w przeglądarkowym `Cache API` (`photo-proofing-enc-v1`, bez zapisu klucza na dysku).
   - `cryptoWorkerPool.ts` + `crypto.worker.ts` (pula 2–4 workerów z transferem `ArrayBuffer`) tną paczki `PPB1` i deszyfrują AES-256-GCM poza głównym wątkiem UI (z fallbackiem do głównego wątku).
   - Siatka miniatur używa `IntersectionObserver` (`rootMargin: '600px'`), dopasowania `object-contain` wewnątrz kontenera `aspect-square`, aktualizacji zaznaczenia/notatek bez przeładowania węzłów DOM oraz preloadingowego okna Lightboxa `[+1, +2, -1, +3, -2]` z `Image.decode()` i 10-elementowym cache LRU.

---

## 4. Kontrakt REST API v1 (`/api/v1`)

Format błędów dla wszystkich endpointów:
```json
{
  "error": {
    "code": "STRING_CODE",
    "message": "Czytelny opis błędu",
    "details": null
  }
}
```

### System i Diagnostyka
- `GET /api/v1/system/status` — `{ installed, phpVersion, version }`
- `POST /api/v1/system/setup` — jednorazowa instalacja (`galleryTitle`, `adminPassword` min. 8 znaków, opcjonalne kontakty/Telegram). Kolejne wywołania zwracają `409 ALREADY_INSTALLED`.
- `GET /api/v1/diagnostics` *(admin lub `settings:read`)* — wersja PHP, rozszerzenia, limity `ini`, zapisywalność katalogów (`storage`, `data`, `photos`, `logs`), statystyki SQLite/WAL i ostatnie 50 wpisów `audit_logs`.
- `POST /api/v1/diagnostics/test` *(sesja admin + CSRF)* — bezpieczny autotest zapisu SQLite i storage.

### Autoryzacja i Tokeny API
- `GET /api/v1/auth/me` — `{ authenticated, csrfToken, hasVaultKey }`
- `POST /api/v1/auth/login` — logowanie admina (rate-limit: 5 prób / 300s), wylicza `vault_key` w sesji.
- `POST /api/v1/auth/logout` *(CSRF jeśli zalogowany)* — wylogowanie sesji admina.
- `GET /api/v1/tokens` *(wyłącznie sesja admina)* — lista tokenów API.
- `POST /api/v1/tokens` *(wyłącznie sesja admina + CSRF)* — utworzenie tokena (`name`, `scopes`, opcjonalnie `expiresAt`), zwraca jawny `token` dokładnie raz.
- `DELETE /api/v1/tokens/{id}` *(wyłącznie sesja admina + CSRF)* — unieważnienie tokena.

### Albumy i Dostęp Klienta
- `GET /api/v1/albums` *(admin lub `albums:read`)* — lista albumów ze statystykami, `coverPhotoId` oraz `isSensitive`.
- `POST /api/v1/albums` *(admin lub `albums:write`)* — utworzenie albumu (`publicTitle` wymagane `1–200`, opcjonalne `internalName` jako notatki `0–2000`, opcjonalne `password`, `isSensitive`, `encryptionKeyHash`).
- `GET /api/v1/albums/{id}` *(admin lub `albums:read`)* — szczegóły albumu.
- `PATCH /api/v1/albums/{id}` *(admin lub `albums:write`)* — edycja tytułu publicznego, notatek (`internalName`), flagi `isSensitive`, zmiana/usunięcie hasła albumu, ustawienie `coverPhotoId`.
- `DELETE /api/v1/albums/{id}` *(admin lub `albums:write`)* — usunięcie albumu wraz z całym katalogiem sesji `storage/photos/<slug>/` po commicie.
- `GET /api/v1/public/albums/{slug}` — publiczne metadane albumu + znormalizowane `contactLinks` (`encryptionKeyHash` ukryte, gdy album wymaga hasła i nie jest odblokowany w sesji ani przez zalogowanego admina).
- `POST /api/v1/public/albums/{slug}/unlock` — weryfikacja hasła albumu (rate-limit: 8 prób / 300s), odblokowanie wyłącznie tego `albumId` w sesji (powiązane z fingerprintem SHA-256 `password_hash`).
- `POST /api/v1/public/albums/{slug}/lock` — zablokowanie konkretnego albumu w sesji bez wylogowywania admina.

### Zdjęcia, Paczki Miniatur i Metadane AI
- `GET /api/v1/albums/{id}/photos` *(admin lub `photos:read`)* — zwraca `{ photos, thumbBundles }` (synchronizuje paczki `PPB1` na dysku).
- `POST /api/v1/albums/{id}/photos` *(admin lub `photos:write`)* — upload multipart (`main`, `thumb`, `encrypted_meta`, `encryption_key_hash`, opcjonalnie `taken_at`, `sort_order`). Przypina lub weryfikuje `encryption_key_hash` albumu (`409` przy niezgodności).
- `PATCH /api/v1/photos/{id}/meta` *(admin lub `photos:write`)* — aktualizacja `encrypted_meta` (oraz opcjonalnie `sortOrder`, `takenAt`), inkrementuje `meta_version`. Docelowy punkt synchronizacji dla lokalnego taggera AI.
- `DELETE /api/v1/photos/{id}` *(admin lub `photos:write`)* — usunięcie pojedynczego zdjęcia.
- `POST /api/v1/albums/{id}/photos/bulk-delete` *(admin lub `photos:write`)* — zbiorcze usuwanie zdjęć `{ photoIds: int[] }`.
- `GET /api/v1/albums/{id}/photos/{photoId}/file?variant=thumb|full` *(admin lub `photos:read`)* — strumieniowanie `.enc` z `ETag`/`304`, `immutable` i opcjonalnym `X-LiteSpeed-Location`.
- `GET /api/v1/albums/{id}/thumb-bundles/{hash}` *(admin lub `photos:read`)* — pobranie paczki `PPB1` miniatur.
- `GET /api/v1/public/albums/{slug}/photos` *(wymaga odblokowania jeśli album ma hasło)* — zwraca `{ photos, thumbBundles }` dla klienta.
- `GET /api/v1/public/albums/{slug}/photos/{photoId}/file?variant=thumb|full` *(wymaga odblokowania jeśli album ma hasło; weryfikuje przynależność zdjęcia do albumu)* — strumieniowanie `.enc`.
- `GET /api/v1/public/albums/{slug}/thumb-bundles/{hash}` *(wymaga odblokowania jeśli album ma hasło)* — pobranie paczki `PPB1` miniatur dla klienta.

### Sejf Kluczy Admina (wyłącznie sesja admina)
- `GET /api/v1/vault` — odszyfrowane klucze `{ keys: { [keyHash]: canonicalBase64 } }`.
- `POST /api/v1/vault` *(+ CSRF)* — normalizuje i szyfruje wklejony klucz (`key`).
- `DELETE /api/v1/vault/{keyHash}` *(+ CSRF)* — usuwa klucz z sejfu.

### Wybory Klientów i Powiadomienia
- `POST /api/v1/public/albums/{slug}/selections` *(wymaga odblokowania jeśli album ma hasło; rate-limit: 5 / 60s)* — zapis wyboru z walidacją imienia, min. 1 kontaktu, poprawności e-maila oraz uwag per zdjęcie (`items: [{ photoId, originalName, note }]`). Zapisuje pełny backup JSONL w `storage/logs/selections.jsonl` i wysyła powiadomienia Telegram (wieloczęściowe przy długich listach, bez `&apos;`).
- `GET /api/v1/selections` *(admin lub `selections:read`, opcjonalny filtr `?album_id=`)* — pełna lista wyborów wraz ze wszystkimi kanałami kontaktu i notatkami per zdjęcie.
- `PATCH /api/v1/selections/{id}` *(admin lub `selections:write`)* — aktualizacja statusu (`new`, `processing`, `completed`).
- `DELETE /api/v1/selections/{id}` *(admin lub `selections:write`)* — usunięcie pojedynczego wyboru klienta.

### Ustawienia i Backup
- `GET /api/v1/settings` *(admin lub `settings:read`)* — odczyt ustawień (bez `VAULT_SALT` i bez ujawniania hasha hasła), w tym `litespeedInternalPrefix`.
- `PUT /api/v1/settings` *(sesja admina + CSRF)* — aktualizacja tytułu, linków kontaktowych, konfiguracji Telegrama oraz `litespeedInternalPrefix`.
- `PUT /api/v1/settings/password` *(sesja admina + CSRF)* — zmiana hasła admina po weryfikacji obecnego hasła + atomowe przeliczenie całego `admin_vault`.
- `GET /api/v1/settings/backup-db` *(wyłącznie sesja admina)* — spójna migawka SQLite (`VACUUM INTO`) zawierająca dane z WAL.

---

## 5. Planowane Narzędzia MCP + AI (Faza 2/4)

Lokalny Companion CLI + serwer MCP w Pythonie będzie komunikował się z API przez `Authorization: Bearer ppk_...`:
- `analyze_folder(path)` — lokalna analiza obrazów na **RTX 5070 Mobile** (tagi, opis, ocena ostrości/jakości, grupowanie).
- `create_album(...)` — wywołanie `POST /api/v1/albums` + wygenerowanie klucza AES-GCM.
- `upload_folder(album_id, path)` — konwersja RAW/JPG, kompresja, zaszyfrowanie obrazu + `encrypted_meta` z tagami AI i równoległy upload do `POST /api/v1/albums/{id}/photos`.
- `sync_ai_tags(album_id)` — aktualizacja metadanych istniejących zdjęć przez `PATCH /api/v1/photos/{id}/meta`.
- `list_selections(album_id)` / `export_raws(album_id, target_dir)` — pobranie wyborów przez `GET /api/v1/selections` i automatyczne skopiowanie wybranych plików RAW/JPG do folderu obróbki.

---

## 6. Wdrożenie na Tanich Hostingach Współdzielonych PHP 8.4 / LiteSpeed

- **Wariant zalecany**: `DocumentRoot` domeny ustawiony na katalog `v2/public/`. Katalogi `v2/src/` oraz `v2/storage/` znajdują się wtedy poza katalogiem publicznym WWW.
- **Wariant alternatywny** (gdy hosting wymusza `public_html`): `v2/storage/.htaccess` blokuje bezpośredni dostęp HTTP (`Require all denied` / `Deny from all`), a reguły w `v2/public/.htaccess` chronią pliki `.sqlite`, `.log`, `.enc`, `.sql`, `.bak` oraz przekierowują `/api/v1/...` do `api.php` (z zachowaniem nagłówka `Authorization` dla PHP-FPM/FastCGI).
- **Opcjonalny offload LiteSpeed (`X-LiteSpeed-Location`)**: w panelu LiteSpeed/OpenLiteSpeed można skonfigurować kontekst wewnętrzny (`Internal Only`), np. URI `/_internal_photos/` -> lokalizacja `../storage/photos/`, a następnie wpisać `/_internal_photos` w **Ustawieniach** aplikacji.
