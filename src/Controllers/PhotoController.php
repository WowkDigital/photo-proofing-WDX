<?php

declare(strict_types=1);

namespace PhotoProofing\Controllers;

use PDO;
use PhotoProofing\Config;
use PhotoProofing\Database;
use PhotoProofing\Http\ApiException;
use PhotoProofing\Http\Request;
use PhotoProofing\Http\Response;
use PhotoProofing\Security\AuthGuard;
use PhotoProofing\Security\Session;
use PhotoProofing\Services\AuditLogger;
use PhotoProofing\Services\PhotoStorage;
use PhotoProofing\Services\SettingsService;
use PhotoProofing\Services\ThumbBundleService;
use PhotoProofing\Services\WebhookService;

final class PhotoController
{
    private const array ALLOWED_AI_STATUSES = ['pending', 'processing', 'done', 'failed'];

    public function __construct(
        private readonly Config $config,
        private readonly Database $db,
        private readonly AuthGuard $guard,
        private readonly Session $session,
        private readonly PhotoStorage $storage,
        private readonly ThumbBundleService $bundles,
        private readonly SettingsService $settings,
        private readonly AuditLogger $logger,
        private readonly WebhookService $webhook
    ) {
    }

    public function adminList(Request $request, array $params): Response
    {
        $this->guard->requireAdminOrToken($request, 'photos:read');
        $albumId = $this->parseId($params['id'] ?? '', 'album');

        $chk = $this->db->pdo()->prepare('SELECT id, slug FROM albums WHERE id = ?');
        $chk->execute([$albumId]);
        $album = $chk->fetch();
        if ($album === false) {
            throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
        }

        $stmt = $this->db->pdo()->prepare(
            'SELECT id, album_id, storage_name, encrypted_meta, sort_order, file_size_full, file_size_thumb, taken_at, meta_version, ai_status, ai_claimed_at, ai_error, created_at
             FROM photos WHERE album_id = ? ORDER BY sort_order ASC, id ASC'
        );
        $stmt->execute([$albumId]);
        $rows = $stmt->fetchAll();

        $thumbBundles = $this->bundles->syncBundlesForAlbum($albumId, (string) $album['slug']);

        return Response::json([
            'photos' => array_map([$this, 'formatAdminPhoto'], $rows),
            'thumbBundles' => $thumbBundles,
        ]);
    }

    public function upload(Request $request, array $params): Response
    {
        if ($request->isPayloadTooLarge()) {
            throw new ApiException(413, 'PAYLOAD_TOO_LARGE', 'Przekroczono maksymalny rozmiar żądania (post_max_size).');
        }

        $auth = $this->guard->requireAdminOrToken($request, 'photos:write');
        $albumId = $this->parseId($params['id'] ?? '', 'album');

        $mainFile = $request->uploadedFile('main');
        $thumbFile = $request->uploadedFile('thumb');

        $mainErr = $mainFile['error'] ?? UPLOAD_ERR_NO_FILE;
        $thumbErr = $thumbFile['error'] ?? UPLOAD_ERR_NO_FILE;
        if (in_array($mainErr, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)
            || in_array($thumbErr, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)
        ) {
            throw new ApiException(413, 'PAYLOAD_TOO_LARGE', 'Przekroczono maksymalny dopuszczalny rozmiar przesyłanego pliku.');
        }

        if (
            $mainFile === null
            || $thumbFile === null
            || $mainErr !== UPLOAD_ERR_OK
            || $thumbErr !== UPLOAD_ERR_OK
        ) {
            throw new ApiException(400, 'INVALID_UPLOAD_FILES', 'Wymagane są oba poprawne pliki: main oraz thumb.');
        }

        $encryptedMeta = trim((string) $request->postField('encrypted_meta', ''));
        if ($encryptedMeta === '' || strlen($encryptedMeta) > 65536) {
            throw new ApiException(400, 'INVALID_ENCRYPTED_META', 'Pole encrypted_meta jest wymagane (maks. 64 KB).');
        }

        $keyHash = strtolower(trim((string) $request->postField('encryption_key_hash', '')));
        if (preg_match('/\A[a-f0-9]{64}\z/', $keyHash) !== 1) {
            throw new ApiException(400, 'INVALID_KEY_HASH', 'Wymagany jest prawidłowy hash klucza SHA-256 (64 znaki hex).');
        }

        $takenAtRaw = $request->postField('taken_at');
        $takenAt = ($takenAtRaw !== null && trim($takenAtRaw) !== '') ? trim($takenAtRaw) : null;
        if ($takenAt !== null && strlen($takenAt) > 64) {
            throw new ApiException(400, 'INVALID_TAKEN_AT', 'Nieprawidłowa wartość taken_at.');
        }

        $sortOrderRaw = $request->postField('sort_order');
        $sortOrder = null;
        if ($sortOrderRaw !== null && trim($sortOrderRaw) !== '') {
            $parsedSort = filter_var($sortOrderRaw, FILTER_VALIDATE_INT);
            if (!is_int($parsedSort)) {
                throw new ApiException(400, 'INVALID_SORT_ORDER', 'Parametr sort_order musi być liczbą całkowitą.');
            }
            $sortOrder = $parsedSort;
        }

        $aiStatusRaw = $request->postField('ai_status');
        $aiStatus = ($aiStatusRaw !== null && trim($aiStatusRaw) !== '') ? trim($aiStatusRaw) : 'pending';
        if (!in_array($aiStatus, ['pending', 'done'], true)) {
            throw new ApiException(400, 'INVALID_AI_STATUS', 'Parametr ai_status przy uploadzie musi mieć wartość pending lub done.');
        }

        $storageName = $this->storage->generateStorageName();
        $storedSlug = null;

        try {
            $photo = $this->db->transaction(function (PDO $pdo) use (
                $albumId,
                $keyHash,
                $mainFile,
                $thumbFile,
                $storageName,
                $encryptedMeta,
                $sortOrder,
                $takenAt,
                $aiStatus,
                &$storedSlug
            ): array {
                $stmtAlbum = $pdo->prepare('SELECT id, slug, encryption_key_hash FROM albums WHERE id = ?');
                $stmtAlbum->execute([$albumId]);
                $album = $stmtAlbum->fetch();

                if (!$album) {
                    throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
                }

                $albumSlug = (string) $album['slug'];
                $now = $this->db->nowUtc();
                $existingHash = $album['encryption_key_hash'];
                if ($existingHash === null || $existingHash === '') {
                    $updAlbum = $pdo->prepare('UPDATE albums SET encryption_key_hash = ?, updated_at = ? WHERE id = ?');
                    $updAlbum->execute([$keyHash, $now, $albumId]);
                } elseif (!hash_equals((string) $existingHash, $keyHash)) {
                    throw new ApiException(409, 'KEY_MISMATCH', 'Przesyłane zdjęcie używa innego klucza szyfrującego niż album.');
                }

                $resolvedSort = $sortOrder;
                if ($resolvedSort === null) {
                    $maxSort = $pdo->prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 FROM photos WHERE album_id = ?');
                    $maxSort->execute([$albumId]);
                    $resolvedSort = (int) $maxSort->fetchColumn();
                }

                $sizes = $this->storage->storeUploadedFiles(
                    $albumSlug,
                    (string) $mainFile['tmp_name'],
                    (string) $thumbFile['tmp_name'],
                    $storageName
                );
                $storedSlug = $albumSlug;

                $ins = $pdo->prepare(
                    'INSERT INTO photos (album_id, storage_name, encrypted_meta, sort_order, file_size_full, file_size_thumb, taken_at, meta_version, ai_status, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)'
                );
                $ins->execute([
                    $albumId,
                    $storageName,
                    $encryptedMeta,
                    $resolvedSort,
                    $sizes['fullSize'],
                    $sizes['thumbSize'],
                    $takenAt,
                    $aiStatus,
                    $now,
                ]);

                $photoId = (int) $pdo->lastInsertId();
                $sel = $pdo->prepare(
                    'SELECT id, album_id, storage_name, encrypted_meta, sort_order, file_size_full, file_size_thumb, taken_at, meta_version, ai_status, ai_claimed_at, ai_error, created_at
                     FROM photos WHERE id = ?'
                );
                $sel->execute([$photoId]);
                return $sel->fetch();
            });
        } catch (\Throwable $e) {
            if ($storedSlug !== null) {
                $this->storage->deleteFiles($storedSlug, $storageName);
            }
            throw $e;
        }

        $this->logger->log('info', 'Dodano zaszyfrowane zdjęcie', $auth['actor'], ['albumId' => $albumId, 'photoId' => (int) $photo['id']], $request->ip());

        return Response::json([
            'photo' => $this->formatAdminPhoto($photo),
        ], 201);
    }

    public function updateMeta(Request $request, array $params): Response
    {
        $auth = $this->guard->requireAdminOrToken($request, 'photos:write');
        $photoId = $this->parseId($params['id'] ?? '', 'photo');
        $body = $request->json();

        $encryptedMeta = trim(Request::scalarString($body, 'encryptedMeta'));
        if ($encryptedMeta === '' || strlen($encryptedMeta) > 65536) {
            throw new ApiException(400, 'INVALID_ENCRYPTED_META', 'Pole encryptedMeta jest wymagane (maks. 64 KB).');
        }

        $updates = ['encrypted_meta = ?', 'meta_version = meta_version + 1'];
        $values = [$encryptedMeta];

        if (array_key_exists('sortOrder', $body)) {
            $sortOrder = filter_var($body['sortOrder'], FILTER_VALIDATE_INT);
            if (!is_int($sortOrder)) {
                throw new ApiException(400, 'INVALID_SORT_ORDER', 'Nieprawidłowa wartość sortOrder.');
            }
            $updates[] = 'sort_order = ?';
            $values[] = $sortOrder;
        }

        if (array_key_exists('takenAt', $body)) {
            $takenAt = $body['takenAt'] === null ? null : trim(Request::scalarString($body, 'takenAt'));
            if ($takenAt !== null && strlen($takenAt) > 64) {
                throw new ApiException(400, 'INVALID_TAKEN_AT', 'Nieprawidłowa wartość takenAt.');
            }
            $updates[] = 'taken_at = ?';
            $values[] = $takenAt === '' ? null : $takenAt;
        }

        if (array_key_exists('aiStatus', $body)) {
            $nextAiStatus = trim(Request::scalarString($body, 'aiStatus'));
            if (!in_array($nextAiStatus, self::ALLOWED_AI_STATUSES, true)) {
                throw new ApiException(400, 'INVALID_AI_STATUS', 'Dozwolone statusy aiStatus: pending, processing, done, failed.');
            }
            $updates[] = 'ai_status = ?';
            $values[] = $nextAiStatus;
            if ($nextAiStatus !== 'processing') {
                $updates[] = 'ai_claimed_at = NULL';
            }
            if ($nextAiStatus === 'done' && !array_key_exists('aiError', $body)) {
                $updates[] = 'ai_error = NULL';
            }
        }

        if (array_key_exists('aiError', $body)) {
            $aiError = $body['aiError'] === null ? null : trim(Request::scalarString($body, 'aiError'));
            if ($aiError !== null && mb_strlen($aiError, 'UTF-8') > 1000) {
                throw new ApiException(400, 'INVALID_AI_ERROR', 'Komunikat aiError może mieć maksymalnie 1000 znaków.');
            }
            $updates[] = 'ai_error = ?';
            $values[] = ($aiError === null || $aiError === '') ? null : $aiError;
        }

        $values[] = $photoId;

        $sql = 'UPDATE photos SET ' . implode(', ', $updates) . ' WHERE id = ?';
        $stmt = $this->db->pdo()->prepare($sql);
        $stmt->execute($values);

        if ($stmt->rowCount() === 0) {
            throw new ApiException(404, 'PHOTO_NOT_FOUND', 'Zdjęcie nie istnieje.');
        }

        $sel = $this->db->pdo()->prepare(
            'SELECT id, album_id, storage_name, encrypted_meta, sort_order, file_size_full, file_size_thumb, taken_at, meta_version, ai_status, ai_claimed_at, ai_error, created_at
             FROM photos WHERE id = ?'
        );
        $sel->execute([$photoId]);
        $row = $sel->fetch();

        $this->logger->log('info', 'Zaktualizowano metadane zdjęcia', $auth['actor'], ['photoId' => $photoId, 'metaVersion' => (int) $row['meta_version']], $request->ip());

        return Response::json([
            'photo' => $this->formatAdminPhoto($row),
        ]);
    }

    public function deleteSingle(Request $request, array $params): Response
    {
        $auth = $this->guard->requireAdminOrToken($request, 'photos:write');
        $photoId = $this->parseId($params['id'] ?? '', 'photo');

        $deleted = $this->db->transaction(function (PDO $pdo) use ($photoId): array {
            $stmt = $pdo->prepare(
                'SELECT p.id, p.album_id, p.storage_name, a.slug
                 FROM photos p
                 JOIN albums a ON a.id = p.album_id
                 WHERE p.id = ?'
            );
            $stmt->execute([$photoId]);
            $photo = $stmt->fetch();
            if (!$photo) {
                throw new ApiException(404, 'PHOTO_NOT_FOUND', 'Zdjęcie nie istnieje.');
            }

            $clrCover = $pdo->prepare('UPDATE albums SET cover_photo_id = NULL, updated_at = ? WHERE id = ? AND cover_photo_id = ?');
            $clrCover->execute([$this->db->nowUtc(), (int) $photo['album_id'], $photoId]);

            $del = $pdo->prepare('DELETE FROM photos WHERE id = ?');
            $del->execute([$photoId]);

            return $photo;
        });

        $this->storage->deleteFiles((string) $deleted['slug'], (string) $deleted['storage_name']);
        $this->logger->log('info', 'Usunięto zdjęcie', $auth['actor'], ['photoId' => $photoId, 'albumId' => (int) $deleted['album_id']], $request->ip());

        return Response::json(['deleted' => true, 'id' => $photoId]);
    }

    public function bulkDelete(Request $request, array $params): Response
    {
        $auth = $this->guard->requireAdminOrToken($request, 'photos:write');
        $albumId = $this->parseId($params['id'] ?? '', 'album');
        $body = $request->json();

        $rawIds = $body['photoIds'] ?? null;
        if (!is_array($rawIds) || $rawIds === [] || count($rawIds) > 2000) {
            throw new ApiException(400, 'INVALID_PHOTO_IDS', 'Podaj listę od 1 do 2000 ID zdjęć.');
        }

        $photoIds = [];
        foreach ($rawIds as $rawId) {
            $id = filter_var($rawId, FILTER_VALIDATE_INT);
            if (!is_int($id) || $id <= 0) {
                throw new ApiException(400, 'INVALID_PHOTO_IDS', 'Wszystkie ID zdjęć muszą być dodatnimi liczbami całkowitymi.');
            }
            $photoIds[$id] = $id;
        }
        $photoIds = array_values($photoIds);

        $deleted = $this->db->transaction(function (PDO $pdo) use ($albumId, $photoIds): array {
            $chk = $pdo->prepare('SELECT id, slug, cover_photo_id FROM albums WHERE id = ?');
            $chk->execute([$albumId]);
            $album = $chk->fetch();
            if (!$album) {
                throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
            }

            $placeholders = implode(', ', array_fill(0, count($photoIds), '?'));
            $selStmt = $pdo->prepare("SELECT id, storage_name FROM photos WHERE album_id = ? AND id IN ($placeholders)");
            $selStmt->execute([$albumId, ...$photoIds]);
            $found = $selStmt->fetchAll();

            if (count($found) !== count($photoIds)) {
                throw new ApiException(400, 'PHOTOS_NOT_IN_ALBUM', 'Część wybranych zdjęć nie istnieje lub nie należy do tego albumu.');
            }

            $coverId = $album['cover_photo_id'] !== null ? (int) $album['cover_photo_id'] : null;
            if ($coverId !== null && in_array($coverId, $photoIds, true)) {
                $clr = $pdo->prepare('UPDATE albums SET cover_photo_id = NULL, updated_at = ? WHERE id = ?');
                $clr->execute([$this->db->nowUtc(), $albumId]);
            }

            $delStmt = $pdo->prepare("DELETE FROM photos WHERE album_id = ? AND id IN ($placeholders)");
            $delStmt->execute([$albumId, ...$photoIds]);

            return [
                'slug' => (string) $album['slug'],
                'storageNames' => array_column($found, 'storage_name'),
            ];
        });

        $albumSlug = $deleted['slug'];
        foreach ($deleted['storageNames'] as $name) {
            $this->storage->deleteFiles($albumSlug, (string) $name);
        }

        $this->logger->log('info', 'Zbiorczo usunięto zdjęcia', $auth['actor'], ['albumId' => $albumId, 'deletedCount' => count($deleted['storageNames'])], $request->ip());

        return Response::json(['deletedCount' => count($deleted['storageNames'])]);
    }

    public function adminFile(Request $request, array $params): Response
    {
        $this->guard->requireAdminOrToken($request, 'photos:read');
        $this->session->close();

        $albumId = $this->parseId($params['id'] ?? '', 'album');
        $photoId = $this->parseId($params['photoId'] ?? '', 'photo');
        $variant = $request->queryParam('variant', 'thumb') ?? 'thumb';

        $stmt = $this->db->pdo()->prepare('SELECT slug FROM albums WHERE id = ?');
        $stmt->execute([$albumId]);
        $slug = $stmt->fetchColumn();
        if (!is_string($slug)) {
            throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
        }

        return $this->servePhotoVariant($albumId, $slug, $photoId, $variant, $request);
    }

    public function adminThumbBundle(Request $request, array $params): Response
    {
        $this->guard->requireAdminOrToken($request, 'photos:read');
        $this->session->close();

        $albumId = $this->parseId($params['id'] ?? '', 'album');
        $hash = (string) ($params['hash'] ?? '');

        $stmt = $this->db->pdo()->prepare('SELECT slug FROM albums WHERE id = ?');
        $stmt->execute([$albumId]);
        $slug = $stmt->fetchColumn();
        if (!is_string($slug)) {
            throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
        }

        return $this->serveThumbBundle($slug, $hash, $request);
    }

    public function aiQueue(Request $request): Response
    {
        $this->guard->requireAdminOrToken($request, 'photos:read');

        $limitRaw = $request->queryParam('limit', '50') ?? '50';
        $limit = filter_var($limitRaw, FILTER_VALIDATE_INT);
        if (!is_int($limit) || $limit < 1 || $limit > 200) {
            throw new ApiException(400, 'INVALID_LIMIT', 'Parametr limit musi być liczbą całkowitą z zakresu 1–200.');
        }

        $albumIdParam = $request->queryParam('album_id');
        $albumId = null;
        if ($albumIdParam !== null && $albumIdParam !== '') {
            $albumId = $this->parseId($albumIdParam, 'album');
        }

        $staleCutoff = gmdate('Y-m-d\TH:i:s\Z', time() - 900);
        $where = "(p.ai_status = 'pending' OR (p.ai_status = 'processing' AND p.ai_claimed_at IS NOT NULL AND p.ai_claimed_at <= ?))";
        $args = [$staleCutoff];
        if ($albumId !== null) {
            $where .= ' AND p.album_id = ?';
            $args[] = $albumId;
        }
        $args[] = $limit;

        $sql = <<<SQL
            SELECT
                p.id AS photo_id,
                p.album_id,
                a.slug AS album_slug,
                p.storage_name,
                p.encrypted_meta,
                a.encryption_key_hash,
                a.worker_wrapped_key,
                p.ai_status,
                p.meta_version
            FROM photos p
            JOIN albums a ON a.id = p.album_id
            WHERE $where
            ORDER BY p.id ASC
            LIMIT ?
        SQL;

        $stmt = $this->db->pdo()->prepare($sql);
        $stmt->execute($args);
        $rows = $stmt->fetchAll();

        return Response::json([
            'items' => array_map([$this, 'formatAiQueueItem'], $rows),
        ]);
    }

    public function aiClaim(Request $request): Response
    {
        $this->guard->requireAdminOrToken($request, 'photos:write');
        $body = $request->json();

        $limit = 10;
        if (array_key_exists('limit', $body)) {
            $parsed = filter_var($body['limit'], FILTER_VALIDATE_INT);
            if (!is_int($parsed) || $parsed < 1 || $parsed > 50) {
                throw new ApiException(400, 'INVALID_LIMIT', 'Parametr limit musi być liczbą całkowitą z zakresu 1–50.');
            }
            $limit = $parsed;
        }

        $albumId = null;
        if (array_key_exists('albumId', $body) && $body['albumId'] !== null && $body['albumId'] !== '') {
            $parsedAlbum = filter_var($body['albumId'], FILTER_VALIDATE_INT);
            if (!is_int($parsedAlbum) || $parsedAlbum <= 0) {
                throw new ApiException(400, 'INVALID_ID', 'Nieprawidłowe ID (album).');
            }
            $albumId = $parsedAlbum;
        }

        $now = $this->db->nowUtc();
        $staleCutoff = gmdate('Y-m-d\TH:i:s\Z', time() - 900);

        $claimedRows = $this->db->transaction(function (PDO $pdo) use ($limit, $albumId, $now, $staleCutoff): array {
            $where = "(p.ai_status = 'pending' OR (p.ai_status = 'processing' AND p.ai_claimed_at IS NOT NULL AND p.ai_claimed_at <= ?))";
            $args = [$staleCutoff];
            if ($albumId !== null) {
                $where .= ' AND p.album_id = ?';
                $args[] = $albumId;
            }
            $args[] = $limit;

            $sql = <<<SQL
                SELECT
                    p.id AS photo_id,
                    p.album_id,
                    a.slug AS album_slug,
                    p.storage_name,
                    p.encrypted_meta,
                    a.encryption_key_hash,
                    a.worker_wrapped_key,
                    p.ai_status,
                    p.meta_version
                FROM photos p
                JOIN albums a ON a.id = p.album_id
                WHERE $where
                ORDER BY p.id ASC
                LIMIT ?
            SQL;

            $stmt = $pdo->prepare($sql);
            $stmt->execute($args);
            $rows = $stmt->fetchAll();

            if ($rows === []) {
                return [];
            }

            $ids = array_map(static fn (array $r): int => (int) $r['photo_id'], $rows);
            $placeholders = implode(', ', array_fill(0, count($ids), '?'));
            $upd = $pdo->prepare("UPDATE photos SET ai_status = 'processing', ai_claimed_at = ? WHERE id IN ($placeholders)");
            $upd->execute([$now, ...$ids]);

            foreach ($rows as &$r) {
                $r['ai_status'] = 'processing';
            }
            unset($r);

            return $rows;
        });

        return Response::json([
            'items' => array_map([$this, 'formatAiQueueItem'], $claimedRows),
        ]);
    }

    public function notifyWorker(Request $request, array $params): Response
    {
        $auth = $this->guard->requireAdminOrToken($request, 'photos:write');
        $albumId = $this->parseId($params['id'] ?? '', 'album');

        $stmt = $this->db->pdo()->prepare('SELECT id, slug FROM albums WHERE id = ?');
        $stmt->execute([$albumId]);
        $album = $stmt->fetch();
        if (!$album) {
            throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
        }

        $cntStmt = $this->db->pdo()->prepare("SELECT COUNT(*) FROM photos WHERE album_id = ? AND ai_status = 'pending'");
        $cntStmt->execute([$albumId]);
        $pendingCount = (int) $cntStmt->fetchColumn();

        $result = $this->webhook->notifyAlbumPhotosReady($albumId, (string) $album['slug'], $pendingCount);

        $this->logger->log('info', 'Powiadomiono workera AI o albumie', $auth['actor'], [
            'albumId' => $albumId,
            'pendingCount' => $pendingCount,
            'sent' => $result['sent'],
            'statusCode' => $result['statusCode'],
        ], $request->ip());

        return Response::json([
            'albumId' => $albumId,
            'pendingCount' => $pendingCount,
            'webhook' => $result,
        ]);
    }

    public function publicList(Request $request, array $params): Response
    {
        $album = $this->requirePublicAlbumUnlocked((string) ($params['slug'] ?? ''));

        $albumId = (int) $album['id'];
        $slug = (string) $album['slug'];

        $stmt = $this->db->pdo()->prepare(
            'SELECT id, storage_name, encrypted_meta, sort_order, taken_at, meta_version
             FROM photos WHERE album_id = ? ORDER BY sort_order ASC, id ASC'
        );
        $stmt->execute([$albumId]);
        $rows = $stmt->fetchAll();

        $photos = array_map(static fn (array $r): array => [
            'id' => (int) $r['id'],
            'storageName' => (string) $r['storage_name'],
            'encryptedMeta' => (string) $r['encrypted_meta'],
            'sortOrder' => (int) $r['sort_order'],
            'takenAt' => $r['taken_at'],
            'metaVersion' => (int) $r['meta_version'],
        ], $rows);

        $thumbBundles = $this->bundles->syncBundlesForAlbum($albumId, $slug);

        return Response::json([
            'photos' => $photos,
            'thumbBundles' => $thumbBundles,
        ]);
    }

    public function publicFile(Request $request, array $params): Response
    {
        $album = $this->requirePublicAlbumUnlocked((string) ($params['slug'] ?? ''), true);
        $photoId = $this->parseId($params['photoId'] ?? '', 'photo');
        $variant = $request->queryParam('variant', 'thumb') ?? 'thumb';

        return $this->servePhotoVariant((int) $album['id'], (string) $album['slug'], $photoId, $variant, $request);
    }

    public function publicThumbBundle(Request $request, array $params): Response
    {
        $album = $this->requirePublicAlbumUnlocked((string) ($params['slug'] ?? ''), true);
        $hash = (string) ($params['hash'] ?? '');

        return $this->serveThumbBundle((string) $album['slug'], $hash, $request);
    }

    private function servePhotoVariant(int $albumId, string $slug, int $photoId, string $variant, Request $request): Response
    {
        if (!in_array($variant, ['thumb', 'full'], true)) {
            throw new ApiException(400, 'INVALID_VARIANT', 'Parametr variant musi mieć wartość thumb lub full.');
        }

        $stmt = $this->db->pdo()->prepare('SELECT storage_name FROM photos WHERE id = ? AND album_id = ?');
        $stmt->execute([$photoId, $albumId]);
        $storageName = $stmt->fetchColumn();

        if (!is_string($storageName)) {
            throw new ApiException(404, 'PHOTO_NOT_FOUND', 'Zdjęcie nie istnieje w tym albumie.');
        }

        $path = $this->storage->getFilePath($slug, $storageName, $variant);
        if ($path === null || !is_file($path)) {
            throw new ApiException(404, 'FILE_NOT_FOUND', 'Zaszyfrowany plik zdjęcia nie istnieje na dysku.');
        }

        $sub = $variant === 'full' ? 'full' : 'thumbs';
        $litespeedLocation = $this->resolveLiteSpeedLocation($slug, $sub, $storageName);

        return Response::file(
            $path,
            'application/octet-stream',
            null,
            true,
            $request->header('if-none-match'),
            null,
            true,
            $litespeedLocation
        );
    }

    private function serveThumbBundle(string $slug, string $hash, Request $request): Response
    {
        if (!PhotoStorage::isValidBundleHash($hash)) {
            throw new ApiException(400, 'INVALID_BUNDLE_HASH', 'Nieprawidłowy identyfikator paczki miniatur.');
        }

        $path = $this->storage->getBundlePath($slug, $hash);
        if ($path === null || !is_file($path)) {
            throw new ApiException(404, 'BUNDLE_NOT_FOUND', 'Paczka miniatur nie istnieje na dysku.');
        }

        $litespeedLocation = $this->resolveLiteSpeedLocation($slug, 'bundles', 'bundle_' . $hash . '.bin');

        return Response::file(
            $path,
            'application/octet-stream',
            null,
            true,
            $request->header('if-none-match'),
            null,
            true,
            $litespeedLocation
        );
    }

    private function resolveLiteSpeedLocation(string $slug, string $sub, string $filename): ?string
    {
        if (!$this->config->shouldEmitLiteSpeedHeader()) {
            return null;
        }

        $prefix = $this->config->litespeedInternalPrefix();
        if ($prefix === '') {
            $prefix = rtrim(trim($this->settings->get('LITESPEED_INTERNAL_PREFIX')), '/');
        }

        if ($prefix === '' || str_contains($prefix, '..') || preg_match('/\A\/[a-zA-Z0-9_\/-]{1,120}\z/', $prefix) !== 1) {
            return null;
        }

        $rel = $this->storage->getRelativeInternalPath($slug, $sub, $filename);
        if ($rel === null) {
            return null;
        }

        return $prefix . '/' . $rel;
    }

    private function requirePublicAlbumUnlocked(string $slug, bool $closeSessionAfterAuth = false): array
    {
        if (!PhotoStorage::isValidSlug($slug)) {
            throw new ApiException(400, 'INVALID_SLUG', 'Nieprawidłowy identyfikator albumu.');
        }

        $stmt = $this->db->pdo()->prepare('SELECT id, slug, password_hash FROM albums WHERE slug = ?');
        $stmt->execute([$slug]);
        $album = $stmt->fetch();

        if (!$album) {
            throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
        }

        $passwordHash = (string) ($album['password_hash'] ?? '');
        if ($passwordHash === '') {
            return $album;
        }

        if (!$this->session->isAlbumUnlocked((int) $album['id'], $passwordHash) && !$this->session->isAdmin()) {
            throw new ApiException(403, 'ALBUM_LOCKED', 'Ten album wymaga podania hasła dostępu.');
        }

        if ($closeSessionAfterAuth) {
            $this->session->close();
        }

        return $album;
    }

    private function formatAdminPhoto(array $row): array
    {
        return [
            'id' => (int) $row['id'],
            'albumId' => (int) $row['album_id'],
            'storageName' => (string) $row['storage_name'],
            'encryptedMeta' => (string) $row['encrypted_meta'],
            'sortOrder' => (int) $row['sort_order'],
            'fileSizeFull' => (int) $row['file_size_full'],
            'fileSizeThumb' => (int) $row['file_size_thumb'],
            'takenAt' => $row['taken_at'],
            'metaVersion' => (int) $row['meta_version'],
            'aiStatus' => (string) ($row['ai_status'] ?? 'pending'),
            'aiClaimedAt' => $row['ai_claimed_at'] ?? null,
            'aiError' => $row['ai_error'] ?? null,
            'createdAt' => (string) $row['created_at'],
        ];
    }

    private function formatAiQueueItem(array $row): array
    {
        return [
            'photoId' => (int) $row['photo_id'],
            'albumId' => (int) $row['album_id'],
            'albumSlug' => (string) $row['album_slug'],
            'storageName' => (string) $row['storage_name'],
            'encryptedMeta' => (string) $row['encrypted_meta'],
            'encryptionKeyHash' => $row['encryption_key_hash'],
            'workerWrappedKey' => $row['worker_wrapped_key'] ?? null,
            'aiStatus' => (string) ($row['ai_status'] ?? 'pending'),
            'metaVersion' => (int) $row['meta_version'],
        ];
    }

    private function parseId(string $raw, string $label): int
    {
        $id = filter_var($raw, FILTER_VALIDATE_INT);
        if (!is_int($id) || $id <= 0) {
            throw new ApiException(400, 'INVALID_ID', 'Nieprawidłowe ID (' . $label . ').');
        }
        return $id;
    }
}
