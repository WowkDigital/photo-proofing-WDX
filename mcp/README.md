# Photo Proofing v2 — Serwer MCP i Worker AI

Pakiet Python (`FastMCP` + daemon workera) do pełnej automatyzacji **Photo Proofing v2**:
- Zarządzanie albumami, generowanie linków klienta,
- Szyfrowany upload folderu zdjęć (`AES-256-GCM`),
- Lokalna analiza jakości (ostrość, ekspozycja, kontrast) z automatycznym ukrywaniem słabych ujęć (`hidden: true` w `encrypted_meta`),
- Eksport wyborów klienta do folderu roboczego (kopiowanie lokalnych RAW/JPG po nazwie + `retouch_notes.txt`),
- Praca zdalna z dwóch urządzeń dzięki kopercie RSA-OAEP (`workerWrappedKey`) i hybrydowemu wyzwalaniu (webhook + polling).

---

## 1. Instalacja

```powershell
cd v2\mcp
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -e ".[dev]"
```

Skopiuj `.env.example` do `.env` i uzupełnij `PP_BASE_URL` oraz `PP_API_TOKEN` (wygenerowany w panelu admina **Tokeny API**).

---

## 2. Jednorazowa konfiguracja kluczy RSA (praca na 2 komputerach)

1. Wygeneruj parę kluczy na maszynie AI (narzędziem MCP `generate_worker_keys` lub w Pythonie):
   ```powershell
   python -c "from photo_proofing_mcp.server import generate_worker_keys; print(generate_worker_keys()['publicKeyPem'])"
   ```
2. Skopiuj wyświetlony blok `-----BEGIN PUBLIC KEY----- ... -----END PUBLIC KEY-----` i wklej go w panelu admina w **Ustawienia -> Worker AI i Webhook -> Klucz publiczny workera AI (PEM)**.
3. *(Opcjonalnie)* Jeśli maszyna AI jest dostępna z internetu (np. przez Tailscale Funnel / Cloudflare Tunnel), wpisz adres `https://.../webhook` w **URL webhooka AI** oraz ustaw ten sam `PP_WEBHOOK_SECRET` w panelu i w `.env`.

---

## 3. Uruchomienie Workera AI w tle

```powershell
photo-proofing-worker
```

Worker jednocześnie nasłuchuje na `POST /webhook` (natychmiastowy start po uploadzie z terenu) oraz odpytuje `POST /api/v1/ai/queue/claim` co `PP_POLL_INTERVAL` sekund jako bezpieczny fallback.

---

## 4. Podpięcie serwera MCP (np. Antigravity / Claude Desktop)

```json
{
  "mcpServers": {
    "photo-proofing": {
      "command": "C:\\Users\\kw314\\Documents\\AG_2.0\\photo_wdx\\v2\\mcp\\.venv\\Scripts\\photo-proofing-mcp.exe",
      "env": {
        "PP_BASE_URL": "https://twoja-domena.pl",
        "PP_API_TOKEN": "ppk_..."
      }
    }
  }
}
```
