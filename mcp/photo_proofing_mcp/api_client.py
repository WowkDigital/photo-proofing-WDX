from __future__ import annotations

from typing import Any

import httpx


class ApiError(RuntimeError):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(f"[{status} {code}] {message}")
        self.status = status
        self.code = code


class PhotoProofingClient:
    def __init__(self, base_url: str, api_token: str, timeout: float = 30.0) -> None:
        if not api_token:
            raise ValueError("PP_API_TOKEN nie jest ustawiony.")
        self.base_url = base_url.rstrip("/")
        self._client = httpx.Client(
            base_url=self.base_url,
            headers={"Authorization": f"Bearer {api_token}"},
            timeout=timeout,
        )

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> "PhotoProofingClient":
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    def _request(self, method: str, path: str, **kwargs: Any) -> Any:
        resp = self._client.request(method, path, **kwargs)
        if not resp.is_success:
            try:
                err = resp.json().get("error", {})
                raise ApiError(resp.status_code, str(err.get("code", "HTTP_ERROR")), str(err.get("message", resp.text)))
            except ApiError:
                raise
            except Exception as exc:
                raise ApiError(resp.status_code, "HTTP_ERROR", resp.text) from exc
        if resp.headers.get("content-type", "").startswith("application/json"):
            return resp.json()
        return resp.content

    def get_settings(self) -> dict[str, Any]:
        return self._request("GET", "/api/v1/settings")["settings"]

    def list_albums(self) -> list[dict[str, Any]]:
        return self._request("GET", "/api/v1/albums")["albums"]

    def get_album(self, album_id: int) -> dict[str, Any]:
        return self._request("GET", f"/api/v1/albums/{album_id}")["album"]

    def create_album(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self._request("POST", "/api/v1/albums", json=payload)["album"]

    def update_album(self, album_id: int, payload: dict[str, Any]) -> dict[str, Any]:
        return self._request("PATCH", f"/api/v1/albums/{album_id}", json=payload)["album"]

    def list_album_photos(self, album_id: int) -> list[dict[str, Any]]:
        return self._request("GET", f"/api/v1/albums/{album_id}/photos")["photos"]

    def upload_photo(
        self,
        album_id: int,
        main_enc: bytes,
        thumb_enc: bytes,
        encrypted_meta: str,
        encryption_key_hash: str,
        taken_at: str | None = None,
        ai_status: str = "pending",
    ) -> dict[str, Any]:
        files = {
            "main": ("main.enc", main_enc, "application/octet-stream"),
            "thumb": ("thumb.enc", thumb_enc, "application/octet-stream"),
        }
        data: dict[str, str] = {
            "encrypted_meta": encrypted_meta,
            "encryption_key_hash": encryption_key_hash,
            "ai_status": ai_status,
        }
        if taken_at:
            data["taken_at"] = taken_at
        return self._request("POST", f"/api/v1/albums/{album_id}/photos", files=files, data=data)["photo"]

    def update_photo_meta(
        self,
        photo_id: int,
        encrypted_meta: str,
        ai_status: str | None = None,
        ai_error: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"encryptedMeta": encrypted_meta}
        if ai_status is not None:
            payload["aiStatus"] = ai_status
        if ai_error is not None:
            payload["aiError"] = ai_error
        return self._request("PATCH", f"/api/v1/photos/{photo_id}/meta", json=payload)["photo"]

    def download_photo_file(self, album_id: int, photo_id: int, variant: str = "thumb") -> bytes:
        return self._request("GET", f"/api/v1/albums/{album_id}/photos/{photo_id}/file", params={"variant": variant})

    def get_ai_queue(self, limit: int = 50, album_id: int | None = None) -> list[dict[str, Any]]:
        params: dict[str, Any] = {"limit": limit}
        if album_id is not None:
            params["album_id"] = album_id
        return self._request("GET", "/api/v1/ai/queue", params=params)["items"]

    def claim_ai_queue(self, limit: int = 10, album_id: int | None = None) -> list[dict[str, Any]]:
        payload: dict[str, Any] = {"limit": limit}
        if album_id is not None:
            payload["albumId"] = album_id
        return self._request("POST", "/api/v1/ai/queue/claim", json=payload)["items"]

    def notify_worker(self, album_id: int) -> dict[str, Any]:
        return self._request("POST", f"/api/v1/albums/{album_id}/notify-worker", json={})

    def list_selections(self, album_id: int | None = None) -> list[dict[str, Any]]:
        params = {"album_id": album_id} if album_id is not None else None
        return self._request("GET", "/api/v1/selections", params=params)["selections"]

    def update_selection_status(self, selection_id: int, status: str) -> dict[str, Any]:
        return self._request("PATCH", f"/api/v1/selections/{selection_id}", json={"status": status})
