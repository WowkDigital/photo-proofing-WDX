from __future__ import annotations

import io
import json
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:
    from mcp.server.mcpserver import MCPServer
except ImportError:  # pragma: no cover - mcp < 2.0 fallback
    from mcp.server.fastmcp import FastMCP as MCPServer  # type: ignore[no-redef]
from PIL import Image, ImageOps

from .analyzer import analyze_image_bytes, analyze_image_path
from .api_client import PhotoProofingClient
from .config import AppConfig
from .crypto import (
    AlbumKeyInfo,
    LocalKeyStore,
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

mcp = MCPServer("photo-proofing-v2")

SUPPORTED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}


def _get_config() -> AppConfig:
    return AppConfig.from_env()


def _resolve_album_key(
    cfg: AppConfig,
    client: PhotoProofingClient,
    album: dict[str, Any],
    album_key: str | None = None,
) -> AlbumKeyInfo:
    store = LocalKeyStore(cfg.keys_store_path)
    if album_key:
        info = parse_canonical_key(album_key)
        store.save(info)
        return info

    key_hash = album.get("encryptionKeyHash")
    if isinstance(key_hash, str) and key_hash:
        cached = store.get(key_hash)
        if cached is not None:
            return cached

    wrapped = album.get("workerWrappedKey")
    if isinstance(wrapped, str) and wrapped and cfg.worker_private_key_path.exists():
        priv_pem = cfg.worker_private_key_path.read_text(encoding="utf-8")
        info = unwrap_album_key(wrapped, priv_pem)
        store.save(info)
        return info

    raise ValueError("Brak klucza albumu w lokalnym sejfie oraz brak koperty workerWrappedKey.")


def _encode_jpeg_variants(path: Path, max_edge: int = 2048, quality: int = 85) -> tuple[bytes, bytes, str | None]:
    with Image.open(path) as raw_img:
        img = ImageOps.exif_transpose(raw_img).convert("RGB")
        taken_at: str | None = None
        try:
            exif = raw_img.getexif()
            dt_str = exif.get(36867) or exif.get(306)
            if isinstance(dt_str, str) and len(dt_str) >= 19:
                dt = datetime.strptime(dt_str[:19], "%Y:%m:%d %H:%M:%S").replace(tzinfo=timezone.utc)
                taken_at = dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        except Exception:
            taken_at = None

        if taken_at is None:
            mtime = datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc)
            taken_at = mtime.strftime("%Y-%m-%dT%H:%M:%SZ")

        main_img = img.copy()
        main_img.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
        main_buf = io.BytesIO()
        main_img.save(main_buf, format="JPEG", quality=quality, optimize=True)

        thumb_img = img.copy()
        thumb_img.thumbnail((400, 400), Image.Resampling.LANCZOS)
        thumb_buf = io.BytesIO()
        thumb_img.save(thumb_buf, format="JPEG", quality=75, optimize=True)

        return main_buf.getvalue(), thumb_buf.getvalue(), taken_at


@mcp.tool()
def generate_worker_keys(overwrite: bool = False) -> dict[str, str]:
    """Generate RSA-2048 worker keypair and return the public PEM to paste into Admin Settings."""
    cfg = _get_config()
    if not overwrite and cfg.worker_private_key_path.exists() and cfg.worker_public_key_path.exists():
        return {
            "status": "existing",
            "privateKeyPath": str(cfg.worker_private_key_path),
            "publicKeyPath": str(cfg.worker_public_key_path),
            "publicKeyPem": cfg.worker_public_key_path.read_text(encoding="utf-8"),
        }

    priv_pem, pub_pem = generate_worker_keypair()
    cfg.worker_private_key_path.parent.mkdir(parents=True, exist_ok=True)
    cfg.worker_public_key_path.parent.mkdir(parents=True, exist_ok=True)
    cfg.worker_private_key_path.write_text(priv_pem, encoding="utf-8")
    cfg.worker_public_key_path.write_text(pub_pem, encoding="utf-8")
    return {
        "status": "created",
        "privateKeyPath": str(cfg.worker_private_key_path),
        "publicKeyPath": str(cfg.worker_public_key_path),
        "publicKeyPem": pub_pem,
    }


@mcp.tool()
def list_albums() -> list[dict[str, Any]]:
    """List all albums from the Photo Proofing v2 server."""
    cfg = _get_config()
    with PhotoProofingClient(cfg.base_url, cfg.api_token) as client:
        return client.list_albums()


@mcp.tool()
def create_album(
    public_title: str,
    internal_name: str = "",
    password: str | None = None,
    is_sensitive: bool = False,
    allow_zip_download: bool = False,
    sort_mode: str = "name_asc",
) -> dict[str, Any]:
    """Create a new encrypted album, save its E2E key locally, and wrap it for the AI worker if configured."""
    cfg = _get_config()
    key_info = generate_album_key()
    store = LocalKeyStore(cfg.keys_store_path)
    store.save(key_info)

    with PhotoProofingClient(cfg.base_url, cfg.api_token) as client:
        worker_wrapped_key: str | None = None
        if cfg.worker_public_key_path.exists():
            pub_pem = cfg.worker_public_key_path.read_text(encoding="utf-8")
            worker_wrapped_key = wrap_album_key(key_info.base64, pub_pem)
        else:
            try:
                settings = client.get_settings()
                if settings.get("aiWorkerPublicKey"):
                    worker_wrapped_key = wrap_album_key(key_info.base64, str(settings["aiWorkerPublicKey"]))
            except Exception:
                pass

        payload: dict[str, Any] = {
            "publicTitle": public_title,
            "internalName": internal_name,
            "encryptionKeyHash": key_info.hash,
            "albumKey": key_info.base64,
            "isSensitive": is_sensitive,
            "allowZipDownload": allow_zip_download,
            "sortMode": sort_mode,
        }
        if password:
            payload["password"] = password
        if worker_wrapped_key:
            payload["workerWrappedKey"] = worker_wrapped_key

        album = client.create_album(payload)

    return {
        "album": album,
        "albumKey": key_info.base64,
        "clientUrl": f"{cfg.base_url}/album/{album['slug']}#{key_info.base64}",
    }


@mcp.tool()
def update_album(
    album_id: int,
    public_title: str | None = None,
    internal_name: str | None = None,
    password: str | None = None,
    cover_photo_id: int | None = None,
    is_sensitive: bool | None = None,
    allow_zip_download: bool | None = None,
    sort_mode: str | None = None,
) -> dict[str, Any]:
    """Update album properties (title, notes, password, cover photo, sensitive flag, ZIP toggle, sort mode)."""
    cfg = _get_config()
    payload: dict[str, Any] = {}
    if public_title is not None:
        payload["publicTitle"] = public_title
    if internal_name is not None:
        payload["internalName"] = internal_name
    if password is not None:
        payload["password"] = password
    if cover_photo_id is not None:
        payload["coverPhotoId"] = cover_photo_id
    if is_sensitive is not None:
        payload["isSensitive"] = is_sensitive
    if allow_zip_download is not None:
        payload["allowZipDownload"] = allow_zip_download
    if sort_mode is not None:
        payload["sortMode"] = sort_mode

    with PhotoProofingClient(cfg.base_url, cfg.api_token) as client:
        return client.update_album(album_id, payload)


@mcp.tool()
def get_client_link(album_id: int, album_key: str | None = None) -> dict[str, str]:
    """Get the shareable client URL (with #key fragment) for an album."""
    cfg = _get_config()
    with PhotoProofingClient(cfg.base_url, cfg.api_token) as client:
        album = client.get_album(album_id)
        key_info = _resolve_album_key(cfg, client, album, album_key)
    return {
        "slug": str(album["slug"]),
        "clientUrl": f"{cfg.base_url}/album/{album['slug']}#{key_info.base64}",
    }


@mcp.tool()
def analyze_folder(folder_path: str, quality_threshold: float | None = None) -> dict[str, Any]:
    """Analyze all JPG/PNG/WebP images in a local folder for sharpness, exposure, and quality."""
    cfg = _get_config()
    threshold = cfg.quality_threshold if quality_threshold is None else max(0.0, min(1.0, quality_threshold))
    root = Path(folder_path)
    if not root.is_dir():
        raise ValueError(f"Folder nie istnieje: {folder_path}")

    results: list[dict[str, Any]] = []
    for file_path in sorted(root.iterdir()):
        if not file_path.is_file() or file_path.suffix.lower() not in SUPPORTED_EXTENSIONS:
            continue
        res = analyze_image_path(file_path, threshold=threshold)
        results.append({
            "file": file_path.name,
            "quality": res.quality,
            "hidden": res.hidden,
            "tags": res.tags,
            "reasons": res.reasons,
            "sharpness": res.sharpness,
            "brightness": res.brightness,
            "contrast": res.contrast,
        })

    hidden_count = sum(1 for r in results if r["hidden"])
    return {
        "folder": str(root),
        "threshold": threshold,
        "total": len(results),
        "hiddenCount": hidden_count,
        "items": results,
    }


@mcp.tool()
def upload_folder(
    album_id: int,
    folder_path: str,
    album_key: str | None = None,
    max_edge: int = 2048,
    jpeg_quality: int = 85,
    analyze_locally: bool = True,
    quality_threshold: float | None = None,
    notify_worker_after: bool = False,
) -> dict[str, Any]:
    """Resize, encrypt E2E, optionally run local AI quality scoring, and upload a folder of photos to an album."""
    cfg = _get_config()
    threshold = cfg.quality_threshold if quality_threshold is None else max(0.0, min(1.0, quality_threshold))
    root = Path(folder_path)
    if not root.is_dir():
        raise ValueError(f"Folder nie istnieje: {folder_path}")

    files = [p for p in sorted(root.iterdir()) if p.is_file() and p.suffix.lower() in SUPPORTED_EXTENSIONS]
    if not files:
        return {"uploaded": 0, "hiddenCount": 0, "message": "Brak obsługiwanych plików JPG/PNG/WebP w folderze."}

    with PhotoProofingClient(cfg.base_url, cfg.api_token, timeout=60.0) as client:
        album = client.get_album(album_id)
        if album_key or album.get("encryptionKeyHash"):
            key_info = _resolve_album_key(cfg, client, album, album_key)
        else:
            key_info = generate_album_key()
            LocalKeyStore(cfg.keys_store_path).save(key_info)

        if not album.get("workerWrappedKey") and cfg.worker_public_key_path.exists():
            wrapped = wrap_album_key(key_info.base64, cfg.worker_public_key_path.read_text(encoding="utf-8"))
            album = client.update_album(album_id, {"workerWrappedKey": wrapped})

        uploaded: list[dict[str, Any]] = []
        hidden_count = 0

        for idx, file_path in enumerate(files, start=1):
            main_bytes, thumb_bytes, taken_at = _encode_jpeg_variants(file_path, max_edge=max_edge, quality=jpeg_quality)

            meta: dict[str, Any] = {
                "originalName": file_path.name,
                "takenAt": taken_at,
                "tags": [],
                "caption": "",
                "quality": None,
                "group": None,
                "hidden": False,
                "aiReasons": [],
            }
            ai_status = "pending"
            if analyze_locally:
                res = analyze_image_bytes(main_bytes, threshold=threshold)
                meta["quality"] = res.quality
                meta["tags"] = res.tags
                meta["hidden"] = res.hidden
                meta["aiReasons"] = res.reasons
                ai_status = "done"
                if res.hidden:
                    hidden_count += 1

            main_enc = encrypt_bytes(main_bytes, key_info.raw)
            thumb_enc = encrypt_bytes(thumb_bytes, key_info.raw)
            meta_enc = encrypt_meta(meta, key_info.raw)

            photo = client.upload_photo(
                album_id=album_id,
                main_enc=main_enc,
                thumb_enc=thumb_enc,
                encrypted_meta=meta_enc,
                encryption_key_hash=key_info.hash,
                taken_at=taken_at,
                ai_status=ai_status,
            )
            uploaded.append({"id": photo["id"], "file": file_path.name, "hidden": meta["hidden"], "quality": meta["quality"]})

        webhook_result = client.notify_worker(album_id) if notify_worker_after else None

    return {
        "albumId": album_id,
        "uploaded": len(uploaded),
        "hiddenCount": hidden_count,
        "clientUrl": f"{cfg.base_url}/album/{album['slug']}#{key_info.base64}",
        "webhook": webhook_result,
        "items": uploaded,
    }


@mcp.tool()
def analyze_album(
    album_id: int,
    album_key: str | None = None,
    quality_threshold: float | None = None,
) -> dict[str, Any]:
    """Download encrypted thumbnails from an album, decrypt locally, evaluate quality, and update encrypted_meta."""
    cfg = _get_config()
    threshold = cfg.quality_threshold if quality_threshold is None else max(0.0, min(1.0, quality_threshold))

    with PhotoProofingClient(cfg.base_url, cfg.api_token, timeout=60.0) as client:
        album = client.get_album(album_id)
        key_info = _resolve_album_key(cfg, client, album, album_key)
        photos = client.list_album_photos(album_id)

        updated = 0
        hidden_count = 0
        for p in photos:
            photo_id = int(p["id"])
            enc_thumb = client.download_photo_file(album_id, photo_id, variant="thumb")
            plain_thumb = decrypt_bytes(enc_thumb, key_info.raw)
            res = analyze_image_bytes(plain_thumb, threshold=threshold)
            meta = decrypt_meta(p["encryptedMeta"], key_info.raw)
            meta["quality"] = res.quality
            meta["tags"] = sorted(set([*meta.get("tags", []), *res.tags]))
            meta["hidden"] = res.hidden
            meta["aiReasons"] = res.reasons

            new_enc_meta = encrypt_meta(meta, key_info.raw)
            client.update_photo_meta(photo_id, new_enc_meta, ai_status="done")
            updated += 1
            if res.hidden:
                hidden_count += 1

    return {"albumId": album_id, "analyzed": updated, "hiddenCount": hidden_count, "threshold": threshold}


@mcp.tool()
def list_selections(album_id: int | None = None) -> list[dict[str, Any]]:
    """List client selections (optionally filtered by album_id)."""
    cfg = _get_config()
    with PhotoProofingClient(cfg.base_url, cfg.api_token) as client:
        return client.list_selections(album_id=album_id)


@mcp.tool()
def update_selection_status(selection_id: int, status: str) -> dict[str, Any]:
    """Update selection status: 'new', 'processing', or 'completed'."""
    cfg = _get_config()
    with PhotoProofingClient(cfg.base_url, cfg.api_token) as client:
        return client.update_selection_status(selection_id, status)


@mcp.tool()
def export_selection(
    selection_id: int,
    target_dir: str | None = None,
    source_dir: str | None = None,
    album_key: str | None = None,
    download_missing_from_server: bool = True,
) -> dict[str, Any]:
    """Export client-selected photos to target_dir (defaults to <source_dir>/wybrane) plus retouch notes."""
    cfg = _get_config()
    if target_dir:
        dest = Path(target_dir)
    elif source_dir:
        dest = Path(source_dir) / "wybrane"
    else:
        raise ValueError("Podaj target_dir lub source_dir.")
    dest.mkdir(parents=True, exist_ok=True)
    dest_resolved = dest.resolve()

    with PhotoProofingClient(cfg.base_url, cfg.api_token, timeout=60.0) as client:
        selections = client.list_selections()
        target_sel = next((s for s in selections if int(s["id"]) == selection_id), None)
        if target_sel is None:
            raise ValueError(f"Nie znaleziono wyboru o ID={selection_id}.")

        album_id = int(target_sel["albumId"])
        source_index_by_name: dict[str, list[Path]] = {}
        source_index_by_stem: dict[str, list[Path]] = {}
        if source_dir:
            src_root = Path(source_dir)
            if not src_root.is_dir():
                raise ValueError(f"Folder źródłowy nie istnieje: {source_dir}")
            for p in src_root.rglob("*"):
                if p.is_file():
                    try:
                        p.resolve().relative_to(dest_resolved)
                        continue
                    except ValueError:
                        pass
                    source_index_by_name.setdefault(p.name.lower(), []).append(p)
                    source_index_by_stem.setdefault(p.stem.lower(), []).append(p)

        key_info: AlbumKeyInfo | None = None
        if download_missing_from_server:
            try:
                album = client.get_album(album_id)
                key_info = _resolve_album_key(cfg, client, album, album_key)
            except Exception:
                key_info = None

        copied: list[str] = []
        downloaded: list[str] = []
        missing: list[str] = []
        notes_lines = [
            f"Wybór #{selection_id} — Album: {target_sel.get('albumInternalName') or target_sel.get('albumSlug')}",
            f"Klient: {target_sel['client']['name']}",
            f"Uwagi ogólne: {target_sel['client'].get('notes', '')}",
            "-" * 60,
        ]

        for item in target_sel["items"]:
            orig_name = str(item.get("originalName") or item.get("storageName"))
            stem = Path(orig_name).stem.lower()
            note = str(item.get("note") or "").strip()
            notes_lines.append(f"{orig_name}" + (f"  -->  {note}" if note else ""))

            matched = source_index_by_stem.get(stem) or source_index_by_name.get(orig_name.lower()) or []
            if matched:
                for src_file in matched:
                    shutil.copy2(src_file, dest / src_file.name)
                    copied.append(src_file.name)
            elif download_missing_from_server and key_info is not None:
                enc_full = client.download_photo_file(album_id, int(item["photoId"]), variant="full")
                plain_full = decrypt_bytes(enc_full, key_info.raw)
                out_name = orig_name if orig_name.lower().endswith((".jpg", ".jpeg", ".png", ".webp")) else f"{Path(orig_name).stem}.jpg"
                (dest / out_name).write_bytes(plain_full)
                downloaded.append(out_name)
            else:
                missing.append(orig_name)

    (dest / "retouch_notes.txt").write_text("\n".join(notes_lines) + "\n", encoding="utf-8")
    (dest / "selection.json").write_text(json.dumps(target_sel, indent=2, ensure_ascii=False), encoding="utf-8")

    return {
        "selectionId": selection_id,
        "targetDir": str(dest),
        "copiedLocal": copied,
        "downloadedFromServer": downloaded,
        "missing": missing,
    }


def main() -> None:
    mcp.run()


if __name__ == "__main__":
    main()
