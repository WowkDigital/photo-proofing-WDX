<?php

declare(strict_types=1);

namespace PhotoProofing\Controllers;

use PDO;
use PhotoProofing\Database;
use PhotoProofing\Http\ApiException;
use PhotoProofing\Http\Request;
use PhotoProofing\Http\Response;
use PhotoProofing\Security\AuthGuard;
use PhotoProofing\Security\Session;
use PhotoProofing\Security\VaultCrypto;
use PhotoProofing\Services\AuditLogger;
use PhotoProofing\Services\PhotoStorage;
use PhotoProofing\Services\SettingsService;

final class AlbumController
{
    public function __construct(
        private readonly Database $db,
        private readonly AuthGuard $guard,
        private readonly Session $session,
        private readonly PhotoStorage $storage,
        private readonly SettingsService $settings,
        private readonly AuditLogger $logger
    ) {
    }

    public function index(Request $request): Response
    {
        $this->guard->requireAdminOrToken($request, 'albums:read');

        $sql = <<<'SQL'
            SELECT
                a.id,
                a.slug,
                a.internal_name,
                a.public_title,
                a.encryption_key_hash,
                a.worker_wrapped_key,
                (a.password_hash IS NOT NULL AND a.password_hash != '') AS has_password,
                a.is_sensitive,
                a.allow_zip_download,
                a.sort_mode,
                COALESCE(a.cover_photo_id, (SELECT p.id FROM photos p WHERE p.album_id = a.id ORDER BY p.sort_order ASC, p.id ASC LIMIT 1)) AS resolved_cover_photo_id,
                a.cover_photo_id AS explicit_cover_photo_id,
                (SELECT COUNT(*) FROM photos p WHERE p.album_id = a.id) AS photo_count,
                (SELECT COUNT(*) FROM selections s WHERE s.album_id = a.id) AS selection_count,
                a.created_at,
                a.updated_at
            FROM albums a
            ORDER BY a.id DESC
        SQL;

        $rows = $this->db->pdo()->query($sql)->fetchAll();
        return Response::json([
            'albums' => array_map([$this, 'formatAdminAlbum'], $rows),
        ]);
    }

    public function create(Request $request): Response
    {
        $auth = $this->guard->requireAdminOrToken($request, 'albums:write');
        $body = $request->json();

        $publicTitle = trim(Request::scalarString($body, 'publicTitle'));
        $internalName = trim(Request::scalarString($body, 'internalName', ''));

        if ($publicTitle === '' || mb_strlen($publicTitle, 'UTF-8') > 200) {
            throw new ApiException(400, 'INVALID_PUBLIC_TITLE', 'Tytuł publiczny albumu musi mieć od 1 do 200 znaków.');
        }
        if (mb_strlen($internalName, 'UTF-8') > 2000) {
            throw new ApiException(400, 'INVALID_INTERNAL_NAME', 'Notatki do albumu mogą mieć maksymalnie 2000 znaków.');
        }

        $passwordHash = null;
        if (isset($body['password']) && is_string($body['password']) && $body['password'] !== '') {
            if (strlen($body['password']) < 4) {
                throw new ApiException(400, 'WEAK_ALBUM_PASSWORD', 'Hasło albumu musi mieć co najmniej 4 znaki.');
            }
            $passwordHash = password_hash($body['password'], PASSWORD_DEFAULT);
        }

        $keyHash = null;
        if (isset($body['encryptionKeyHash']) && $body['encryptionKeyHash'] !== null && $body['encryptionKeyHash'] !== '') {
            if (!is_string($body['encryptionKeyHash'])) {
                throw new ApiException(400, 'INVALID_KEY_HASH', 'Nieprawidłowy format encryptionKeyHash (wymagane 64 znaki hex).');
            }
            $normalizedHash = strtolower(trim($body['encryptionKeyHash']));
            if (preg_match('/\A[a-f0-9]{64}\z/', $normalizedHash) !== 1) {
                throw new ApiException(400, 'INVALID_KEY_HASH', 'Nieprawidłowy format encryptionKeyHash (wymagane 64 znaki hex).');
            }
            $keyHash = $normalizedHash;
        }

        $isSensitive = !empty($body['isSensitive']) ? 1 : 0;
        $allowZipDownload = !empty($body['allowZipDownload']) ? 1 : 0;
        $sortMode = $this->parseSortMode($body['sortMode'] ?? 'name_asc');
        $workerWrappedKey = $this->parseWorkerWrappedKey($body['workerWrappedKey'] ?? null);

        $canonicalAlbumKey = null;
        if (isset($body['albumKey']) && $body['albumKey'] !== null && $body['albumKey'] !== '') {
            if (!is_string($body['albumKey'])) {
                throw new ApiException(400, 'INVALID_ENCRYPTION_KEY', 'Nieprawidłowy format pola albumKey.');
            }
            try {
                $canonicalAlbumKey = VaultCrypto::canonicalizeKey($body['albumKey']);
            } catch (\InvalidArgumentException $e) {
                throw new ApiException(400, 'INVALID_ENCRYPTION_KEY', $e->getMessage());
            }
            if ($keyHash !== null && !hash_equals($keyHash, $canonicalAlbumKey['hash'])) {
                throw new ApiException(400, 'KEY_HASH_MISMATCH', 'Hash klucza encryptionKeyHash nie zgadza się z przekazanym albumKey.');
            }
            $keyHash = $canonicalAlbumKey['hash'];
        }

        $slug = bin2hex(random_bytes(8));
        $now = $this->db->nowUtc();

        $stmt = $this->db->pdo()->prepare(
            'INSERT INTO albums (slug, internal_name, public_title, encryption_key_hash, worker_wrapped_key, password_hash, is_sensitive, allow_zip_download, sort_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        $stmt->execute([$slug, $internalName, $publicTitle, $keyHash, $workerWrappedKey, $passwordHash, $isSensitive, $allowZipDownload, $sortMode, $now, $now]);
        $id = (int) $this->db->pdo()->lastInsertId();

        if ($canonicalAlbumKey !== null) {
            $this->storeKeyForAdminVault($canonicalAlbumKey['hash'], $canonicalAlbumKey['base64'], $now);
        }

        $this->logger->log('info', 'Utworzono album', $auth['actor'], ['albumId' => $id, 'slug' => $slug], $request->ip());

        return Response::json([
            'album' => $this->fetchAdminAlbumById($id),
        ], 201);
    }

    public function show(Request $request, array $params): Response
    {
        $this->guard->requireAdminOrToken($request, 'albums:read');
        $id = $this->parseId($params['id'] ?? '');
        $album = $this->fetchAdminAlbumById($id);
        if ($album === null) {
            throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
        }
        return Response::json(['album' => $album]);
    }

    public function update(Request $request, array $params): Response
    {
        $auth = $this->guard->requireAdminOrToken($request, 'albums:write');
        $id = $this->parseId($params['id'] ?? '');
        $body = $request->json();

        $existing = $this->fetchAdminAlbumById($id);
        if ($existing === null) {
            throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
        }

        $updates = [];
        $values = [];

        if (array_key_exists('internalName', $body)) {
            $internalName = trim(Request::scalarString($body, 'internalName', ''));
            if (mb_strlen($internalName, 'UTF-8') > 2000) {
                throw new ApiException(400, 'INVALID_INTERNAL_NAME', 'Notatki do albumu mogą mieć maksymalnie 2000 znaków.');
            }
            $updates[] = 'internal_name = ?';
            $values[] = $internalName;
        }

        if (array_key_exists('publicTitle', $body)) {
            $publicTitle = trim(Request::scalarString($body, 'publicTitle'));
            if ($publicTitle === '' || mb_strlen($publicTitle, 'UTF-8') > 200) {
                throw new ApiException(400, 'INVALID_PUBLIC_TITLE', 'Tytuł publiczny albumu musi mieć od 1 do 200 znaków.');
            }
            $updates[] = 'public_title = ?';
            $values[] = $publicTitle;
        }

        if (array_key_exists('coverPhotoId', $body)) {
            if ($body['coverPhotoId'] === null) {
                $updates[] = 'cover_photo_id = NULL';
            } else {
                $coverId = filter_var($body['coverPhotoId'], FILTER_VALIDATE_INT);
                if (!is_int($coverId) || $coverId <= 0) {
                    throw new ApiException(400, 'INVALID_COVER_PHOTO', 'Nieprawidłowe ID zdjęcia okładkowego.');
                }
                $chk = $this->db->pdo()->prepare('SELECT 1 FROM photos WHERE id = ? AND album_id = ?');
                $chk->execute([$coverId, $id]);
                if ($chk->fetchColumn() === false) {
                    throw new ApiException(400, 'INVALID_COVER_PHOTO', 'Wybrane zdjęcie okładkowe nie należy do tego albumu.');
                }
                $updates[] = 'cover_photo_id = ?';
                $values[] = $coverId;
            }
        }

        if (array_key_exists('password', $body)) {
            if ($body['password'] === null || $body['password'] === '') {
                $updates[] = 'password_hash = NULL';
            } elseif (is_string($body['password'])) {
                if (strlen($body['password']) < 4) {
                    throw new ApiException(400, 'WEAK_ALBUM_PASSWORD', 'Hasło albumu musi mieć co najmniej 4 znaki.');
                }
                $updates[] = 'password_hash = ?';
                $values[] = password_hash($body['password'], PASSWORD_DEFAULT);
            } else {
                throw new ApiException(400, 'INVALID_PASSWORD', 'Nieprawidłowy typ hasła.');
            }
        }

        if (array_key_exists('isSensitive', $body)) {
            $updates[] = 'is_sensitive = ?';
            $values[] = !empty($body['isSensitive']) ? 1 : 0;
        }
        if (array_key_exists('allowZipDownload', $body)) {
            $updates[] = 'allow_zip_download = ?';
            $values[] = !empty($body['allowZipDownload']) ? 1 : 0;
        }
        if (array_key_exists('sortMode', $body)) {
            $updates[] = 'sort_mode = ?';
            $values[] = $this->parseSortMode($body['sortMode']);
        }
        if (array_key_exists('workerWrappedKey', $body)) {
            $updates[] = 'worker_wrapped_key = ?';
            $values[] = $this->parseWorkerWrappedKey($body['workerWrappedKey']);
        }

        $canonicalAlbumKey = null;
        if (array_key_exists('albumKey', $body) && $body['albumKey'] !== null && $body['albumKey'] !== '') {
            if (!is_string($body['albumKey'])) {
                throw new ApiException(400, 'INVALID_ENCRYPTION_KEY', 'Nieprawidłowy format pola albumKey.');
            }
            try {
                $canonicalAlbumKey = VaultCrypto::canonicalizeKey($body['albumKey']);
            } catch (\InvalidArgumentException $e) {
                throw new ApiException(400, 'INVALID_ENCRYPTION_KEY', $e->getMessage());
            }
            $existingHash = $existing['encryptionKeyHash'] ?? null;
            if (is_string($existingHash) && $existingHash !== '' && !hash_equals($existingHash, $canonicalAlbumKey['hash'])) {
                throw new ApiException(409, 'KEY_MISMATCH', 'Przekazany klucz albumKey nie zgadza się z istniejącym encryptionKeyHash albumu.');
            }
            if (!is_string($existingHash) || $existingHash === '') {
                $updates[] = 'encryption_key_hash = ?';
                $values[] = $canonicalAlbumKey['hash'];
            }
            $this->storeKeyForAdminVault($canonicalAlbumKey['hash'], $canonicalAlbumKey['base64'], $this->db->nowUtc());
        }

        if ($updates === []) {
            return Response::json(['album' => $this->fetchAdminAlbumById($id)]);
        }

        $updates[] = 'updated_at = ?';
        $values[] = $this->db->nowUtc();
        $values[] = $id;

        $sql = 'UPDATE albums SET ' . implode(', ', $updates) . ' WHERE id = ?';
        $this->db->pdo()->prepare($sql)->execute($values);

        $this->logger->log('info', 'Zaktualizowano album', $auth['actor'], ['albumId' => $id], $request->ip());

        return Response::json(['album' => $this->fetchAdminAlbumById($id)]);
    }

    public function delete(Request $request, array $params): Response
    {
        $auth = $this->guard->requireAdminOrToken($request, 'albums:write');
        $id = $this->parseId($params['id'] ?? '');

        $deletedInfo = $this->db->transaction(static function (PDO $pdo) use ($id): array {
            $chk = $pdo->prepare('SELECT id, slug FROM albums WHERE id = ?');
            $chk->execute([$id]);
            $albumRow = $chk->fetch();
            if ($albumRow === false) {
                throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
            }

            $stmtFiles = $pdo->prepare('SELECT COUNT(*) FROM photos WHERE album_id = ?');
            $stmtFiles->execute([$id]);
            $photoCount = (int) $stmtFiles->fetchColumn();

            $del = $pdo->prepare('DELETE FROM albums WHERE id = ?');
            $del->execute([$id]);

            return [
                'slug' => (string) $albumRow['slug'],
                'deletedFiles' => $photoCount,
            ];
        });

        $this->storage->deleteAlbumDirectory($deletedInfo['slug']);

        $this->logger->log('info', 'Usunięto album', $auth['actor'], ['albumId' => $id, 'deletedFiles' => $deletedInfo['deletedFiles']], $request->ip());

        return Response::json(['deleted' => true, 'id' => $id]);
    }

    public function publicShow(Request $request, array $params): Response
    {
        $slug = (string) ($params['slug'] ?? '');
        if (preg_match('/\A[a-zA-Z0-9_-]{1,128}\z/', $slug) !== 1) {
            throw new ApiException(400, 'INVALID_SLUG', 'Nieprawidłowy identyfikator albumu.');
        }

        $sql = <<<'SQL'
            SELECT
                a.id,
                a.slug,
                a.public_title,
                a.encryption_key_hash,
                a.password_hash,
                a.allow_zip_download,
                a.sort_mode,
                COALESCE(a.cover_photo_id, (SELECT p.id FROM photos p WHERE p.album_id = a.id ORDER BY p.sort_order ASC, p.id ASC LIMIT 1)) AS cover_photo_id,
                (SELECT COUNT(*) FROM photos p WHERE p.album_id = a.id) AS photo_count
            FROM albums a
            WHERE a.slug = ?
        SQL;

        $stmt = $this->db->pdo()->prepare($sql);
        $stmt->execute([$slug]);
        $row = $stmt->fetch();

        if (!$row) {
            throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
        }

        $albumId = (int) $row['id'];
        $passwordHash = (string) ($row['password_hash'] ?? '');
        $requiresPassword = $passwordHash !== '';
        $isUnlocked = !$requiresPassword || $this->session->isAlbumUnlocked($albumId, $passwordHash) || $this->session->isAdmin();

        return Response::json([
            'album' => [
                'slug' => (string) $row['slug'],
                'publicTitle' => (string) $row['public_title'],
                'requiresPassword' => $requiresPassword,
                'isUnlocked' => $isUnlocked,
                'encryptionKeyHash' => $isUnlocked ? $row['encryption_key_hash'] : null,
                'coverPhotoId' => $isUnlocked && $row['cover_photo_id'] !== null ? (int) $row['cover_photo_id'] : null,
                'photoCount' => $isUnlocked ? (int) $row['photo_count'] : null,
                'allowZipDownload' => $isUnlocked && (bool) ($row['allow_zip_download'] ?? 0),
                'sortMode' => $isUnlocked ? (string) ($row['sort_mode'] ?? 'name_asc') : 'name_asc',
            ],
            'contactLinks' => $this->settings->normalizeContactLinks(),
        ]);
    }

    private function fetchAdminAlbumById(int $id): ?array
    {
        $sql = <<<'SQL'
            SELECT
                a.id,
                a.slug,
                a.internal_name,
                a.public_title,
                a.encryption_key_hash,
                a.worker_wrapped_key,
                (a.password_hash IS NOT NULL AND a.password_hash != '') AS has_password,
                a.is_sensitive,
                a.allow_zip_download,
                a.sort_mode,
                COALESCE(a.cover_photo_id, (SELECT p.id FROM photos p WHERE p.album_id = a.id ORDER BY p.sort_order ASC, p.id ASC LIMIT 1)) AS resolved_cover_photo_id,
                a.cover_photo_id AS explicit_cover_photo_id,
                (SELECT COUNT(*) FROM photos p WHERE p.album_id = a.id) AS photo_count,
                (SELECT COUNT(*) FROM selections s WHERE s.album_id = a.id) AS selection_count,
                a.created_at,
                a.updated_at
            FROM albums a
            WHERE a.id = ?
        SQL;

        $stmt = $this->db->pdo()->prepare($sql);
        $stmt->execute([$id]);
        $row = $stmt->fetch();
        return $row ? $this->formatAdminAlbum($row) : null;
    }

    private function formatAdminAlbum(array $row): array
    {
        return [
            'id' => (int) $row['id'],
            'slug' => (string) $row['slug'],
            'internalName' => (string) $row['internal_name'],
            'publicTitle' => (string) $row['public_title'],
            'encryptionKeyHash' => $row['encryption_key_hash'],
            'workerWrappedKey' => $row['worker_wrapped_key'] ?? null,
            'hasPassword' => (bool) $row['has_password'],
            'isSensitive' => (bool) ($row['is_sensitive'] ?? 0),
            'allowZipDownload' => (bool) ($row['allow_zip_download'] ?? 0),
            'sortMode' => (string) ($row['sort_mode'] ?? 'name_asc'),
            'coverPhotoId' => $row['resolved_cover_photo_id'] !== null ? (int) $row['resolved_cover_photo_id'] : null,
            'explicitCoverPhotoId' => $row['explicit_cover_photo_id'] !== null ? (int) $row['explicit_cover_photo_id'] : null,
            'photoCount' => (int) $row['photo_count'],
            'selectionCount' => (int) $row['selection_count'],
            'createdAt' => (string) $row['created_at'],
            'updatedAt' => (string) $row['updated_at'],
        ];
    }

    private function parseSortMode(mixed $raw): string
    {
        if (!is_string($raw)) {
            throw new ApiException(400, 'INVALID_SORT_MODE', 'Nieprawidłowy tryb sortowania albumu.');
        }
        $mode = trim($raw);
        if (!in_array($mode, ['name_asc', 'date_asc', 'date_desc'], true)) {
            throw new ApiException(400, 'INVALID_SORT_MODE', 'Dozwolone tryby sortowania: name_asc, date_asc, date_desc.');
        }
        return $mode;
    }

    private function storeKeyForAdminVault(string $keyHash, string $canonicalBase64, string $now): void
    {
        $hex = $this->session->getVaultKeyHex();
        if ($hex !== null && strlen($hex) === 64 && ctype_xdigit($hex)) {
            $rawVaultKey = hex2bin($hex);
            if ($rawVaultKey !== false && strlen($rawVaultKey) === 32) {
                $enc = VaultCrypto::encrypt($canonicalBase64, $rawVaultKey);
                $stmt = $this->db->pdo()->prepare(
                    'INSERT INTO admin_vault (key_hash, encrypted_data, iv, tag, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?)
                     ON CONFLICT(key_hash) DO UPDATE SET
                         encrypted_data = excluded.encrypted_data,
                         iv = excluded.iv,
                         tag = excluded.tag,
                         updated_at = excluded.updated_at'
                );
                $stmt->execute([$keyHash, $enc['encrypted'], $enc['iv'], $enc['tag'], $now, $now]);
                return;
            }
        }

        $vaultSalt = $this->settings->get('VAULT_SALT');
        $adminHash = $this->settings->get('ADMIN_PASSWORD_HASH');
        if ($vaultSalt === '' || $adminHash === '') {
            return;
        }
        $bridgeKey = VaultCrypto::deriveBridgeKey($vaultSalt, $adminHash);
        $enc = VaultCrypto::encrypt($canonicalBase64, $bridgeKey);
        $stmt = $this->db->pdo()->prepare(
            'INSERT INTO pending_vault_keys (key_hash, encrypted_data, iv, tag, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(key_hash) DO UPDATE SET
                 encrypted_data = excluded.encrypted_data,
                 iv = excluded.iv,
                 tag = excluded.tag,
                 created_at = excluded.created_at'
        );
        $stmt->execute([$keyHash, $enc['encrypted'], $enc['iv'], $enc['tag'], $now]);
    }

    private function parseWorkerWrappedKey(mixed $raw): ?string
    {
        if ($raw === null || $raw === '') {
            return null;
        }
        if (!is_string($raw)) {
            throw new ApiException(400, 'INVALID_WRAPPED_KEY', 'Nieprawidłowy format workerWrappedKey.');
        }
        $trimmed = trim($raw);
        if ($trimmed === '') {
            return null;
        }
        if (strlen($trimmed) > 4096) {
            throw new ApiException(400, 'INVALID_WRAPPED_KEY', 'Pole workerWrappedKey może mieć maksymalnie 4096 znaków.');
        }
        return $trimmed;
    }

    private function parseId(string $raw): int
    {
        $id = filter_var($raw, FILTER_VALIDATE_INT);
        if (!is_int($id) || $id <= 0) {
            throw new ApiException(400, 'INVALID_ID', 'Nieprawidłowe ID albumu.');
        }
        return $id;
    }
}
