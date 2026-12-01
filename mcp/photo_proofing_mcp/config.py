from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv


@dataclass(frozen=True)
class AppConfig:
    base_url: str
    api_token: str
    keys_store_path: Path
    worker_private_key_path: Path
    worker_public_key_path: Path
    quality_threshold: float
    webhook_host: str
    webhook_port: int
    webhook_secret: str
    poll_interval: int

    @classmethod
    def from_env(cls) -> "AppConfig":
        load_dotenv()
        base_url = os.getenv("PP_BASE_URL", "http://127.0.0.1:8081").rstrip("/")
        api_token = os.getenv("PP_API_TOKEN", "").strip()
        keys_store_path = Path(os.getenv("PP_KEYS_STORE_PATH", "./keys_store.json"))
        worker_private_key_path = Path(os.getenv("PP_WORKER_PRIVATE_KEY_PATH", "./worker_private.pem"))
        worker_public_key_path = Path(os.getenv("PP_WORKER_PUBLIC_KEY_PATH", "./worker_public.pem"))

        raw_threshold = float(os.getenv("PP_QUALITY_THRESHOLD", "0.45"))
        quality_threshold = max(0.0, min(1.0, raw_threshold))

        webhook_host = os.getenv("PP_WEBHOOK_HOST", "0.0.0.0").strip() or "0.0.0.0"
        webhook_port = int(os.getenv("PP_WEBHOOK_PORT", "8765"))
        webhook_secret = os.getenv("PP_WEBHOOK_SECRET", "").strip()
        poll_interval = max(5, int(os.getenv("PP_POLL_INTERVAL", "60")))

        return cls(
            base_url=base_url,
            api_token=api_token,
            keys_store_path=keys_store_path,
            worker_private_key_path=worker_private_key_path,
            worker_public_key_path=worker_public_key_path,
            quality_threshold=quality_threshold,
            webhook_host=webhook_host,
            webhook_port=webhook_port,
            webhook_secret=webhook_secret,
            poll_interval=poll_interval,
        )
