from __future__ import annotations

import numpy as np
from PIL import Image, ImageDraw

from photo_proofing_mcp.analyzer import analyze_image_bytes
from photo_proofing_mcp.crypto import (
    decrypt_bytes,
    decrypt_meta,
    encrypt_bytes,
    encrypt_meta,
    generate_album_key,
    generate_worker_keypair,
    parse_canonical_key,
    unwrap_album_key,
    wrap_album_key,
)
from photo_proofing_mcp.worker import verify_webhook_signature


def test_aes_gcm_roundtrip_and_canonical_key() -> None:
    key = generate_album_key()
    parsed_b64 = parse_canonical_key(key.base64)
    parsed_hex = parse_canonical_key(key.raw.hex())
    parsed_url = parse_canonical_key(f"https://example.com/album/abc#{key.base64}")

    assert parsed_b64.hash == key.hash
    assert parsed_hex.hash == key.hash
    assert parsed_url.hash == key.hash

    plaintext = b"hello-photo-proofing-v2"
    enc = encrypt_bytes(plaintext, key.raw)
    assert len(enc) == 12 + len(plaintext) + 16
    assert decrypt_bytes(enc, key.raw) == plaintext


def test_meta_roundtrip_with_hidden_and_reasons() -> None:
    key = generate_album_key()
    meta = {
        "originalName": "DSC0001.ARW",
        "takenAt": "2026-12-01T00:00:00Z",
        "tags": ["portret", "nieostre"],
        "caption": "Test",
        "quality": 0.31,
        "group": "plener",
        "hidden": True,
        "aiReasons": ["low_sharpness"],
    }
    enc_meta = encrypt_meta(meta, key.raw)
    dec = decrypt_meta(enc_meta, key.raw)
    assert dec == meta


def test_rsa_oaep_worker_key_wrap_unwrap() -> None:
    priv_pem, pub_pem = generate_worker_keypair()
    key = generate_album_key()
    wrapped = wrap_album_key(key.base64, pub_pem)
    unwrapped = unwrap_album_key(wrapped, priv_pem)
    assert unwrapped.base64 == key.base64
    assert unwrapped.hash == key.hash


def test_analyzer_scores_sharp_higher_than_flat_blur() -> None:
    import io

    # Flat/blurry image
    flat_img = Image.new("RGB", (400, 300), (120, 120, 120))
    flat_buf = io.BytesIO()
    flat_img.save(flat_buf, format="JPEG")
    flat_res = analyze_image_bytes(flat_buf.getvalue(), threshold=0.45)

    # Sharp high-contrast pattern
    rng = np.random.default_rng(42)
    checker = Image.new("RGB", (400, 300), (20, 20, 20))
    draw = ImageDraw.Draw(checker)
    for x in range(0, 400, 16):
        for y in range(0, 300, 16):
            if (x // 16 + y // 16) % 2 == 0:
                c = int(rng.integers(180, 250))
                draw.rectangle([x, y, x + 15, y + 15], fill=(c, c, c))
    sharp_buf = io.BytesIO()
    checker.save(sharp_buf, format="JPEG")
    sharp_res = analyze_image_bytes(sharp_buf.getvalue(), threshold=0.45)

    assert sharp_res.quality > flat_res.quality
    assert flat_res.hidden is True
    assert "low_sharpness" in flat_res.reasons


def test_webhook_hmac_verification() -> None:
    import hashlib
    import hmac

    payload = b'{"event":"album.photos_ready"}'
    secret = "my-secret"
    sig = "sha256=" + hmac.new(secret.encode(), payload, hashlib.sha256).hexdigest()
    assert verify_webhook_signature(payload, sig, secret) is True
    assert verify_webhook_signature(payload, "sha256=deadbeef", secret) is False
