# Photo Proofing v2 — Przewodnik Pracy, Testów Playwright i Wdrożenia

Kompaktowa instrukcja uruchomienia lokalnego, testowania automatycznego (**REST API + Playwright E2E**) oraz przygotowania paczki na hosting **PHP 8.4 / LiteSpeed**.  
Szczegóły architektury i pełny kontrakt endpointów znajdują się w [`SPEC.md`](./SPEC.md).

---

## 1. Wymagania lokalne

- **PHP 8.4+** z rozszerzeniami: `pdo_sqlite`, `sqlite3`, `openssl`, `curl`, `gd`, `mbstring`
- **Node.js 22+** (w PowerShell na Windows używaj `npm.cmd` oraz `npx.cmd` zamiast `npm`/`npx`)
- **Google Chrome** (lub Microsoft Edge) — testy Playwright domyślnie używają lokalnego kanału `chrome`, bez pobierania osobnej przeglądarki Chromium

Instalacja zależności frontendu i Playwrighta (jednorazowo):

```powershell
Set-Location v2\frontend
npm.cmd install
```

---

## 2. Uruchomienie i budowanie lokalne

### Start lokalnego serwera deweloperskiego (PHP)

Z katalogu głównego repozytorium:

```powershell
php -S 127.0.0.1:8081 -t v2/public v2/public/router.php
```

- Panel admina: `http://127.0.0.1:8081/admin`
- Router `v2/public/router.php` przekazuje `/api/v1/...` do `api.php`, serwuje statyczne pliki z `v2/public/` (w tym bundlowany Web Worker `assets/crypto.worker-*.js`) oraz obsługuje fallback SPA (`index.html`).

### Przebudowanie frontendu (`TypeScript + Vite -> v2/public/`)

```powershell
Set-Location v2\frontend
npm.cmd run build
```

Komenda uruchamia sprawdzanie typów (`tsc --noEmit`) i buduje statyczne zasoby bezpośrednio do `v2/public/` (`emptyOutDir: false`, więc pliki `.php` i `.htaccess` w `v2/public/` zostają nienaruszone).

---

## 3. Testowanie automatyczne (API + Playwright)

> **Ważne:** Zarówno testy API (`node --test`), jak i testy Playwright uruchamiają **własny izolowany serwer PHP** z tymczasowym katalogiem `PROOFING_STORAGE_DIR` w `os.tmpdir()`.  
> **Nie naruszają Twojej lokalnej bazy ani zdjęć w `v2/storage/`** i same po sobie sprzątają.

### Komendy testowe (z katalogu `v2/frontend/`)

| Komenda | Co uruchamia |
| :--- | :--- |
| `npm.cmd run test:all` | **Pełna weryfikacja**: `build` + testy REST API + wszystkie testy Playwright |
| `npm.cmd run test:api` | Testy integracyjne REST API (`node --test ../tests/api.test.mjs`) |
| `npm.cmd run test:e2e` | Wszystkie testy Playwright w trybie headless (`1` worker, bez powtórzeń) |
| `npm.cmd run test:e2e:headed` | Testy Playwright w **widocznym oknie przeglądarki Chrome** (podgląd na żywo) |

### Uruchamianie pojedynczego testu i przeglądanie raportów

```powershell
Set-Location v2\frontend

# Tylko główny flow admin + klient + hasło + sejf + ZIP + flaga sensitive
npx.cmd playwright test e2e/proofing-flow.spec.ts

# Tylko test wydajności na 30 zdjęciach (paczki miniatur PPB1, Web Worker, Cache API, Lightbox)
npx.cmd playwright test e2e/gallery-performance.spec.ts

# Własny port lub przeglądarka Edge zamiast Chrome
$env:PW_PORT = "18090"
$env:PW_CHANNEL = "msedge"
npx.cmd playwright test

# Otwarcie raportu HTML po testach (zrzuty ekranu / trace / wideo przy błędach)
npx.cmd playwright show-report
```

### Co dokładnie testują scenariusze Playwright (`v2/frontend/e2e/`)

1. **`e2e/proofing-flow.spec.ts`** (kolejno na izolowanym serwerze `127.0.0.1:18082`):
   - **Test 1**: Pierwsza instalacja (`/setup`), logowanie admina, tworzenie/unieważnianie tokenu API (`ppk_...`), zapis ustawień kontaktu i diagnostyka SQLite WAL.
   - **Test 2**: Utworzenie albumu (tytuł publiczny + opcjonalne notatki + generator hasła + własne hasło), szyfrowanie i upload 3 zdjęć JPG, ustawienie okładki, zbiorcze usuwanie.
   - **Test 3**: Galeria klienta — brama hasła, odrzucenie błędnego klucza `#...`, zaznaczanie zdjęć, notatki do retuszu, trwałość po przeładowaniu (`localStorage`), filtr `Wybrane`, Lightbox, wysyłka wyboru i pobranie `.zip`.
   - **Test 4**: Weryfikacja wyboru w panelu admina, zmiana statusu (`completed`) i usunięcie zgłoszenia.
   - **Test 5**: Podgląd albumu chronionego hasłem przez zalogowanego admina bez monitu o hasło, cofnięcie dostępu klienta po rotacji hasła albumu oraz ukrycie/odsłonięcie albumu z flagą **`sensitive`**.
2. **`e2e/gallery-performance.spec.ts`**:
   - Generuje 30 kolorowych, numerowanych zdjęć (1600×1066 + miniatura 400×267) przy użyciu `seed-30-photos.mjs`.
   - Sprawdza: dokładnie **1** żądanie `/thumb-bundles/` i **0** pojedynczych żądań `/file?variant=thumb` przy otwarciu galerii, **0** przerysowań węzłów DOM przy klikaniu wyboru, szybkie przełączanie 15 klatek w Lightboxie (`ArrowRight`), oraz **0** żądań sieciowych po `page.reload()` (100% z lokalnego `Cache API` + deszyfrowanie w Web Workerze).

### Wskazówka na etap dopracowywania wyglądu (UI/CSS)

Wszystkie kluczowe elementy interfejsu mają stabilne atrybuty **`data-testid`** (np. `new-album-btn`, `album-modal-submit`, `generate-album-pw-btn`, `album-sensitive-checkbox`, `toggle-sensitive-btn`, `client-photo-card`, `photo-select-btn`, `lightbox-modal`, `order-submit`).  
Podczas przyszłej zmiany klas Tailwind lub układu wizualnego **zachowaj istniejące `data-testid`** — dzięki temu po każdej zmianie stylu możesz jednym poleceniem `npm.cmd run test:e2e` upewnić się, że cała logika nadal działa bez regresji.

---

## 4. Ręczne generowanie albumu testowego (30 zdjęć)

Skrypt `v2/scripts/seed-30-photos.mjs` tworzy album na działającym serwerze (np. `http://127.0.0.1:8081`) z szyfrowanymi 30 zdjęciami i wypisuje gotowy link klienta oraz admina w JSON:

```powershell
# Domyślnie: BASE_URL=http://127.0.0.1:8081, COUNT=30
$env:ADMIN_PASSWORD = "admin1234#"
node v2/scripts/seed-30-photos.mjs

# Własna liczba zdjęć i adres serwera:
$env:BASE_URL = "http://127.0.0.1:8081"
$env:ADMIN_PASSWORD = "admin1234#"
$env:COUNT = "50"
node v2/scripts/seed-30-photos.mjs
```

---

## 5. Kontrola składni PHP i czystości stanu

Szybkie sprawdzenie składni wszystkich plików PHP:

```powershell
Get-ChildItem -Path v2\src, v2\public -Filter *.php -Recurse | ForEach-Object { php -l $_.FullName }
```

---

## 6. Wdrożenie na hosting współdzielony PHP 8.4 / LiteSpeed

1. Zbuduj frontend produkcyjnie (`cd v2\frontend && npm.cmd run build`).
2. Na serwer wyślij katalogi:
   - `v2/public/` (zawiera `api.php`, `.htaccess`, `index.html`, `assets/` z workerem — **pomiń `router.php` lub pozostaw zablokowany przez `.htaccess`**)
   - `v2/src/`
   - `v2/storage/` (z zachowaniem `v2/storage/.htaccess`, bez lokalnych baz testowych `.sqlite` / zdjęć z dev)
   - **Nie wgrywaj** `v2/frontend/node_modules/`, `v2/tests/` ani `v2/scripts/`.
3. Jeśli hosting nie obsługuje `DocumentRoot` na `v2/public/`, zadbaj o ochronę katalogu `storage/` (`.htaccess` jest już dodany) oraz ustaw uprawnienia zapisu `0755` dla `v2/storage/{data,photos,logs}`.
4. *(Opcjonalnie dla LiteSpeed)* Skonfiguruj wewnętrzny kontekst `/_internal_photos/` -> `../storage/photos/` i wpisz `/_internal_photos` w panelu admina w **Ustawienia -> LiteSpeed Internal Prefix**.
