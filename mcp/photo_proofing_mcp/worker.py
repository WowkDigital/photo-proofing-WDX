from __future__ import annotations

import hashlib
import hmac
import json
import logging
import signal
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from .analyzer import analyze_image_bytes
from .api_client import PhotoProofingClient
from .config import AppConfig
from .crypto import LocalKeyStore, decrypt_bytes, decrypt_meta, encrypt_meta, unwrap_album_key

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("photo-proofing-worker")


def verify_webhook_signature(payload: bytes, signature_header: str | None, secret: str) -> bool:
    if not secret:
        return True
    if not signature_header or not signature_header.startswith("sha256="):
        return False
    expected = "sha256=" + hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature_header.strip())


def process_pending_batch(cfg: AppConfig, album_id: int | None = None, limit: int = 10) -> int:
    if not cfg.worker_private_key_path.exists():
        logger.warning("Brak pliku klucza prywatnego workera (%s). Uruchom generate_worker_keys.", cfg.worker_private_key_path)
        return 0

    private_pem = cfg.worker_private_key_path.read_text(encoding="utf-8")
    key_store = LocalKeyStore(cfg.keys_store_path)

    processed = 0
    with PhotoProofingClient(cfg.base_url, cfg.api_token, timeout=60.0) as client:
        try:
            settings = client.get_settings()
            threshold = float(settings.get("aiDefaultQualityThreshold", cfg.quality_threshold))
        except Exception:
            threshold = cfg.quality_threshold

        while True:
            items = client.claim_ai_queue(limit=limit, album_id=album_id)
            if not items:
                break

            for item in items:
                photo_id = int(item["photoId"])
                item_album_id = int(item["albumId"])
                try:
                    key_hash = str(item.get("encryptionKeyHash") or "")
                    key_info = key_store.get(key_hash) if key_hash else None
                    if key_info is None:
                        wrapped = item.get("workerWrappedKey")
                        if not isinstance(wrapped, str) or not wrapped:
                            raise RuntimeError("Brak koperty klucza workerWrappedKey dla albumu.")
                        key_info = unwrap_album_key(wrapped, private_pem)
                        key_store.save(key_info)

                    enc_thumb = client.download_photo_file(item_album_id, photo_id, variant="thumb")
                    plain_thumb = decrypt_bytes(enc_thumb, key_info.raw)
                    res = analyze_image_bytes(plain_thumb, threshold=threshold)

                    meta = decrypt_meta(str(item["encryptedMeta"]), key_info.raw)
                    meta["quality"] = res.quality
                    meta["tags"] = sorted(set([*meta.get("tags", []), *res.tags]))
                    meta["hidden"] = res.hidden
                    meta["aiReasons"] = res.reasons

                    new_enc_meta = encrypt_meta(meta, key_info.raw)
                    client.update_photo_meta(photo_id, new_enc_meta, ai_status="done")
                    processed += 1
                    logger.info(
                        "Przetworzono photoId=%d (albumId=%d): quality=%.3f hidden=%s",
                        photo_id,
                        item_album_id,
                        res.quality,
                        res.hidden,
                    )
                except Exception as exc:
                    logger.exception("Błąd przetwarzania photoId=%d: %s", photo_id, exc)
                    try:
                        client.update_photo_meta(
                            photo_id,
                            str(item["encryptedMeta"]),
                            ai_status="failed",
                            ai_error=str(exc)[:900],
                        )
                    except Exception:
                        pass

    return processed


def run_worker_daemon(cfg: AppConfig) -> None:
    wakeup_event = threading.Event()
    stop_event = threading.Event()
    album_hint_lock = threading.Lock()
    pending_album_hint: list[int | None] = [None]

    class WebhookHandler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            if self.path != "/webhook":
                self.send_response(404)
                self.end_headers()
                return

            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(min(length, 1024 * 64))
            sig = self.headers.get("X-PhotoProofing-Signature")
            if not verify_webhook_signature(raw_body, sig, cfg.webhook_secret):
                self.send_response(401)
                self.end_headers()
                return

            try:
                data: dict[str, Any] = json.loads(raw_body.decode("utf-8"))
                alb_id = data.get("albumId")
                with album_hint_lock:
                    pending_album_hint[0] = int(alb_id) if isinstance(alb_id, int) else None
            except Exception:
                pass

            wakeup_event.set()
            self.send_response(202)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"accepted":true}')

        def log_message(self, format: str, *args: object) -> None:
            logger.debug(format, *args)

    server = ThreadingHTTPServer((cfg.webhook_host, cfg.webhook_port), WebhookHandler)
    http_thread = threading.Thread(target=server.serve_forever, daemon=True)
    http_thread.start()
    logger.info(
        "Worker AI uruchomiony: webhook http://%s:%d/webhook, polling co %ds",
        cfg.webhook_host,
        cfg.webhook_port,
        cfg.poll_interval,
    )

    def _stop(*_args: object) -> None:
        stop_event.set()
        wakeup_event.set()

    signal.signal(signal.SIGINT, _stop)
    signal.signal(signal.SIGTERM, _stop)

    try:
        while not stop_event.is_set():
            with album_hint_lock:
                hint = pending_album_hint[0]
                pending_album_hint[0] = None

            try:
                count = process_pending_batch(cfg, album_id=hint)
                if count > 0:
                    logger.info("Zakończono partię AI: %d zdjęć", count)
            except Exception as exc:
                logger.exception("Błąd pętli pollingu kolejki AI: %s", exc)

            wakeup_event.wait(timeout=cfg.poll_interval)
            wakeup_event.clear()
    finally:
        server.shutdown()
        server.server_close()
        logger.info("Worker AI zatrzymany.")


def main() -> None:
    cfg = AppConfig.from_env()
    run_worker_daemon(cfg)


if __name__ == "__main__":
    main()
