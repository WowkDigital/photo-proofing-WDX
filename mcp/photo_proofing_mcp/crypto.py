from __future__ import annotations

import base64
import hashlib
import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


@dataclass(frozen=True)
class AlbumKeyInfo:
    raw: bytes
    base64: str
    hash: str


def generate_album_key() -> AlbumKeyInfo:
    raw = os.urandom(32)
    b64 = base64.b64encode(raw).decode("ascii")
    key_hash = hashlib.sha256(b64.encode("utf-8")).hexdigest()
    return AlbumKeyInfo(raw=raw, base64=b64, hash=key_hash)


def parse_canonical_key(key_input: str) -> AlbumKeyInfo:
    candidate = key_input.strip()
    if "#" in candidate:
        candidate = candidate.split("#")[-1].strip()
    if not candidate:
        raise ValueError("Klucz szyfrujący nie może być pusty.")

    if re.fullmatch(r"[a-fA-F0-9]{64}", candidate):
        raw = bytes.fromhex(candidate)
    else:
        b64 = candidate.replace("-", "+").replace("_", "/")
        pad = (-len(b64)) % 4
        if pad:
            b64 += "=" * pad
        try:
            raw = base64.b64decode(b64, validate=True)
        except Exception as exc:
            raise ValueError("Nieprawidłowy format klucza szyfrującego.") from exc

    if len(raw) != 32:
        raise ValueError("Klucz szyfrujący musi mieć dokładnie 256 bitów (32 bajty).")

    canonical_b64 = base64.b64encode(raw).decode("ascii")
    key_hash = hashlib.sha256(canonical_b64.encode("utf-8")).hexdigest()
    return AlbumKeyInfo(raw=raw, base64=canonical_b64, hash=key_hash)


def encrypt_bytes(plain: bytes, raw_key: bytes) -> bytes:
    iv = os.urandom(12)
    aesgcm = AESGCM(raw_key)
    cipher = aesgcm.encrypt(iv, plain, None)
    return iv + cipher


def decrypt_bytes(encrypted: bytes, raw_key: bytes) -> bytes:
    if len(encrypted) < 28:
        raise ValueError("Uszkodzone lub zbyt krótkie dane zaszyfrowane.")
    iv = encrypted[:12]
    cipher = encrypted[12:]
    aesgcm = AESGCM(raw_key)
    return aesgcm.decrypt(iv, cipher, None)


def encrypt_meta(meta: dict[str, Any], raw_key: bytes) -> str:
    payload = json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    enc = encrypt_bytes(payload, raw_key)
    return base64.b64encode(enc).decode("ascii")


def decrypt_meta(encrypted_meta_b64: str, raw_key: bytes) -> dict[str, Any]:
    raw_enc = base64.b64decode(encrypted_meta_b64)
    plain = decrypt_bytes(raw_enc, raw_key)
    parsed = json.loads(plain.decode("utf-8"))
    if not isinstance(parsed, dict):
        parsed = {}
    return {
        "originalName": parsed.get("originalName") if isinstance(parsed.get("originalName"), str) else "zdjecie.jpg",
        "takenAt": parsed.get("takenAt") if isinstance(parsed.get("takenAt"), str) else None,
        "tags": [t for t in parsed.get("tags", []) if isinstance(t, str)] if isinstance(parsed.get("tags"), list) else [],
        "caption": parsed.get("caption") if isinstance(parsed.get("caption"), str) else "",
        "quality": float(parsed["quality"]) if isinstance(parsed.get("quality"), (int, float)) else None,
        "group": parsed.get("group") if isinstance(parsed.get("group"), str) else None,
        "hidden": bool(parsed.get("hidden")) if isinstance(parsed.get("hidden"), bool) else False,
        "aiReasons": [r for r in parsed.get("aiReasons", []) if isinstance(r, str)] if isinstance(parsed.get("aiReasons"), list) else [],
    }


def generate_worker_keypair(key_size: int = 2048) -> tuple[str, str]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=key_size)
    private_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")
    public_pem = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode("ascii")
    return private_pem, public_pem


def wrap_album_key(album_key_b64: str, public_key_pem: str) -> str:
    public_key = serialization.load_pem_public_key(public_key_pem.encode("utf-8"))
    ciphertext = public_key.encrypt(  # type: ignore[union-attr]
        album_key_b64.encode("utf-8"),
        padding.OAEP(
            mgf=padding.MGF1(algorithm=hashes.SHA256()),
            algorithm=hashes.SHA256(),
            label=None,
        ),
    )
    return base64.b64encode(ciphertext).decode("ascii")


def unwrap_album_key(wrapped_b64: str, private_key_pem: str) -> AlbumKeyInfo:
    private_key = serialization.load_pem_private_key(private_key_pem.encode("utf-8"), password=None)
    ciphertext = base64.b64decode(wrapped_b64)
    plain = private_key.decrypt(  # type: ignore[union-attr]
        ciphertext,
        padding.OAEP(
            mgf=padding.MGF1(algorithm=hashes.SHA256()),
            algorithm=hashes.SHA256(),
            label=None,
        ),
    )
    return parse_canonical_key(plain.decode("utf-8"))


class LocalKeyStore:
    """Persistent local JSON map of key_hash -> canonical base64 album key."""

    def __init__(self, path: Path) -> None:
        self.path = path

    def load_all(self) -> dict[str, str]:
        if not self.path.exists():
            return {}
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return {str(k): str(v) for k, v in data.items()}
        except Exception:
            pass
        return {}

    def get(self, key_hash: str) -> AlbumKeyInfo | None:
        b64 = self.load_all().get(key_hash)
        if not b64:
            return None
        return parse_canonical_key(b64)

    def save(self, key_info: AlbumKeyInfo) -> None:
        data = self.load_all()
        data[key_info.hash] = key_info.base64
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(data, indent=2, sort_keys=True), encoding="utf-8")
