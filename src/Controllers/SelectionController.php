<?php

declare(strict_types=1);

namespace PhotoProofing\Controllers;

use PDO;
use PhotoProofing\Database;
use PhotoProofing\Http\ApiException;
use PhotoProofing\Http\Request;
use PhotoProofing\Http\Response;
use PhotoProofing\Security\AuthGuard;
use PhotoProofing\Security\RateLimiter;
use PhotoProofing\Security\Session;
use PhotoProofing\Services\AuditLogger;
use PhotoProofing\Services\TelegramService;

final class SelectionController
{
    private const array ALLOWED_STATUSES = ['new', 'processing', 'completed'];

    public function __construct(
        private readonly Database $db,
        private readonly AuthGuard $guard,
        private readonly Session $session,
        private readonly RateLimiter $rateLimiter,
        private readonly AuditLogger $logger,
        private readonly TelegramService $telegram
    ) {
    }

    public function publicSubmit(Request $request, array $params): Response
    {
        $slug = (string) ($params['slug'] ?? '');
        if (preg_match('/\A[a-zA-Z0-9_-]{1,128}\z/', $slug) !== 1) {
            throw new ApiException(400, 'INVALID_SLUG', 'Nieprawidłowy identyfikator albumu.');
        }

        $stmtAlbum = $this->db->pdo()->prepare('SELECT id, slug, internal_name, password_hash FROM albums WHERE slug = ?');
        $stmtAlbum->execute([$slug]);
        $album = $stmtAlbum->fetch();

        if (!$album) {
            throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
        }

        $albumId = (int) $album['id'];
        $passwordHash = (string) ($album['password_hash'] ?? '');
        $requiresPassword = $passwordHash !== '';
        if ($requiresPassword && !$this->session->isAlbumUnlocked($albumId, $passwordHash) && !$this->session->isAdmin()) {
            throw new ApiException(403, 'ALBUM_LOCKED', 'Ten album wymaga podania hasła dostępu.');
        }

        $ip = $request->ip();
        $limit = $this->rateLimiter->hit('selection_submit', $ip, 5, 60);
        if (!$limit['allowed']) {
            throw new ApiException(
                429,
                'RATE_LIMITED',
                'Zbyt częste wysyłanie formularza. Poczekaj chwilę przed kolejnym wysłaniem.',
                ['retryAfter' => $limit['retryAfter']],
                ['Retry-After' => (string) $limit['retryAfter']]
            );
        }

        $body = $request->json();
        $validated = $this->validateSubmission($body);
        $client = $validated['client'];
        $items = $validated['items'];
        $now = $this->db->nowUtc();

        $saved = $this->db->transaction(static function (PDO $pdo) use ($albumId, $client, $items, $ip, $now): array {
            $photoIds = array_column($items, 'photoId');
            $placeholders = implode(', ', array_fill(0, count($photoIds), '?'));

            $stmtPhotos = $pdo->prepare("SELECT id, storage_name FROM photos WHERE album_id = ? AND id IN ($placeholders)");
            $stmtPhotos->execute([$albumId, ...$photoIds]);
            $rows = $stmtPhotos->fetchAll();

            $storageById = [];
            foreach ($rows as $row) {
                $storageById[(int) $row['id']] = (string) $row['storage_name'];
            }

            foreach ($items as $item) {
                if (!isset($storageById[$item['photoId']])) {
                    throw new ApiException(
                        400,
                        'PHOTOS_NOT_IN_ALBUM',
                        'Wybrane zdjęcia nie należą do tego albumu lub zostały usunięte.'
                    );
                }
            }

            $insSel = $pdo->prepare(
                'INSERT INTO selections (
                    album_id, client_name, client_email, client_phone,
                    client_telegram, client_instagram, client_facebook,
                    client_notes, status, ip_address, telegram_notified, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)'
            );
            $insSel->execute([
                $albumId,
                $client['name'],
                $client['email'],
                $client['phone'],
                $client['telegram'],
                $client['instagram'],
                $client['facebook'],
                $client['notes'],
                'new',
                $ip,
                $now,
            ]);

            $selectionId = (int) $pdo->lastInsertId();
            $insItem = $pdo->prepare(
                'INSERT INTO selection_items (selection_id, photo_id, storage_name, original_name, note) VALUES (?, ?, ?, ?, ?)'
            );

            $resolvedItems = [];
            foreach ($items as $item) {
                $storageName = $storageById[$item['photoId']];
                $insItem->execute([
                    $selectionId,
                    $item['photoId'],
                    $storageName,
                    $item['originalName'],
                    $item['note'],
                ]);
                $resolvedItems[] = [
                    'photoId' => $item['photoId'],
                    'storageName' => $storageName,
                    'originalName' => $item['originalName'],
                    'note' => $item['note'],
                ];
            }

            return [
                'selectionId' => $selectionId,
                'items' => $resolvedItems,
            ];
        });

        $selectionId = $saved['selectionId'];
        $resolvedItems = $saved['items'];

        $this->logger->appendSelectionBackup([
            'selectionId' => $selectionId,
            'createdAt' => $now,
            'albumId' => $albumId,
            'albumSlug' => (string) $album['slug'],
            'albumInternalName' => (string) $album['internal_name'],
            'client' => $client,
            'items' => $resolvedItems,
            'ip' => $ip,
        ]);

        $this->logger->log('info', 'Klient zapisał wybór zdjęć', 'client', [
            'selectionId' => $selectionId,
            'albumId' => $albumId,
            'itemCount' => count($resolvedItems),
        ], $ip);

        $telegramOk = $this->telegram->isEnabled()
            && $this->telegram->sendSelectionNotification((string) $album['internal_name'], $client, $resolvedItems);
        if ($telegramOk) {
            $updTg = $this->db->pdo()->prepare('UPDATE selections SET telegram_notified = 1 WHERE id = ?');
            $updTg->execute([$selectionId]);
        }

        return Response::json([
            'selection' => [
                'id' => $selectionId,
                'status' => 'new',
                'itemCount' => count($resolvedItems),
                'telegramNotified' => $telegramOk,
                'createdAt' => $now,
            ],
        ], 201);
    }

    public function adminList(Request $request): Response
    {
        $this->guard->requireAdminOrToken($request, 'selections:read');
        $albumIdParam = $request->queryParam('album_id');

        $where = '';
        $args = [];
        if ($albumIdParam !== null && $albumIdParam !== '') {
            $albumId = filter_var($albumIdParam, FILTER_VALIDATE_INT);
            if (!is_int($albumId) || $albumId <= 0) {
                throw new ApiException(400, 'INVALID_ALBUM_ID', 'Nieprawidłowy parametr album_id.');
            }
            $where = 'WHERE s.album_id = ?';
            $args[] = $albumId;
        }

        $sql = <<<SQL
            SELECT
                s.id,
                s.album_id,
                a.slug AS album_slug,
                a.internal_name AS album_internal_name,
                a.encryption_key_hash,
                s.client_name,
                s.client_email,
                s.client_phone,
                s.client_telegram,
                s.client_instagram,
                s.client_facebook,
                s.client_notes,
                s.status,
                s.telegram_notified,
                s.created_at
            FROM selections s
            JOIN albums a ON a.id = s.album_id
            $where
            ORDER BY s.id DESC
        SQL;

        $stmt = $this->db->pdo()->prepare($sql);
        $stmt->execute($args);
        $selections = $stmt->fetchAll();

        $itemsBySelection = [];
        if ($selections !== []) {
            $ids = array_map(static fn (array $r): int => (int) $r['id'], $selections);
            $placeholders = implode(', ', array_fill(0, count($ids), '?'));
            $stmtItems = $this->db->pdo()->prepare(
                "SELECT selection_id, photo_id, storage_name, original_name, note
                 FROM selection_items WHERE selection_id IN ($placeholders) ORDER BY id ASC"
            );
            $stmtItems->execute($ids);
            foreach ($stmtItems->fetchAll() as $item) {
                $sid = (int) $item['selection_id'];
                $itemsBySelection[$sid][] = [
                    'photoId' => (int) $item['photo_id'],
                    'storageName' => (string) $item['storage_name'],
                    'originalName' => (string) $item['original_name'],
                    'note' => (string) $item['note'],
                ];
            }
        }

        $formatted = array_map(static function (array $row) use ($itemsBySelection): array {
            $id = (int) $row['id'];
            return [
                'id' => $id,
                'albumId' => (int) $row['album_id'],
                'albumSlug' => (string) $row['album_slug'],
                'albumInternalName' => (string) $row['album_internal_name'],
                'encryptionKeyHash' => $row['encryption_key_hash'],
                'client' => [
                    'name' => (string) $row['client_name'],
                    'email' => (string) $row['client_email'],
                    'phone' => (string) $row['client_phone'],
                    'telegram' => (string) $row['client_telegram'],
                    'instagram' => (string) $row['client_instagram'],
                    'facebook' => (string) $row['client_facebook'],
                    'notes' => (string) $row['client_notes'],
                ],
                'status' => (string) $row['status'],
                'telegramNotified' => (bool) $row['telegram_notified'],
                'createdAt' => (string) $row['created_at'],
                'items' => $itemsBySelection[$id] ?? [],
            ];
        }, $selections);

        return Response::json(['selections' => $formatted]);
    }

    public function updateStatus(Request $request, array $params): Response
    {
        $auth = $this->guard->requireAdminOrToken($request, 'selections:write');
        $id = filter_var($params['id'] ?? '', FILTER_VALIDATE_INT);
        if (!is_int($id) || $id <= 0) {
            throw new ApiException(400, 'INVALID_ID', 'Nieprawidłowe ID wyboru.');
        }

        $body = $request->json();
        $status = Request::scalarString($body, 'status');
        if (!in_array($status, self::ALLOWED_STATUSES, true)) {
            throw new ApiException(400, 'INVALID_STATUS', 'Dozwolone statusy: new, processing, completed.');
        }

        $stmt = $this->db->pdo()->prepare('UPDATE selections SET status = ? WHERE id = ?');
        $stmt->execute([$status, $id]);

        if ($stmt->rowCount() === 0) {
            $chk = $this->db->pdo()->prepare('SELECT id FROM selections WHERE id = ?');
            $chk->execute([$id]);
            if ($chk->fetch() === false) {
                throw new ApiException(404, 'SELECTION_NOT_FOUND', 'Wybór klienta nie istnieje.');
            }
        }

        $this->logger->log('info', 'Zmieniono status wyboru', $auth['actor'], ['selectionId' => $id, 'status' => $status], $request->ip());

        return Response::json(['id' => $id, 'status' => $status]);
    }

    public function delete(Request $request, array $params): Response
    {
        $auth = $this->guard->requireAdminOrToken($request, 'selections:write');
        $id = filter_var($params['id'] ?? '', FILTER_VALIDATE_INT);
        if (!is_int($id) || $id <= 0) {
            throw new ApiException(400, 'INVALID_ID', 'Nieprawidłowe ID wyboru.');
        }

        $stmt = $this->db->pdo()->prepare('DELETE FROM selections WHERE id = ?');
        $stmt->execute([$id]);

        if ($stmt->rowCount() === 0) {
            throw new ApiException(404, 'SELECTION_NOT_FOUND', 'Wybór klienta nie istnieje.');
        }

        $this->logger->log('info', 'Usunięto wybór klienta', $auth['actor'], ['selectionId' => $id], $request->ip());

        return Response::json(['deleted' => true, 'id' => $id]);
    }

    /**
     * @return array{
     *   client: array<string, string>,
     *   items: list<array{photoId: int, originalName: string, note: string}>
     * }
     */
    private function validateSubmission(array $body): array
    {
        $clientRaw = $body['client'] ?? null;
        if (!is_array($clientRaw)) {
            throw new ApiException(400, 'INVALID_CLIENT_DATA', 'Brak obiektu danych klienta.');
        }

        $name = trim(Request::scalarString($clientRaw, 'name'));
        if ($name === '' || mb_strlen($name, 'UTF-8') > 200) {
            throw new ApiException(400, 'INVALID_CLIENT_NAME', 'Imię i nazwisko klienta jest wymagane (maks. 200 znaków).');
        }

        $email = trim(Request::scalarString($clientRaw, 'email'));
        $phone = trim(Request::scalarString($clientRaw, 'phone'));
        $telegram = trim(Request::scalarString($clientRaw, 'telegram'));
        $instagram = trim(Request::scalarString($clientRaw, 'instagram'));
        $facebook = trim(Request::scalarString($clientRaw, 'facebook'));
        $notes = trim(Request::scalarString($clientRaw, 'notes'));

        foreach ([$email, $phone, $telegram, $instagram, $facebook] as $contactField) {
            if (mb_strlen($contactField, 'UTF-8') > 255) {
                throw new ApiException(400, 'CONTACT_TOO_LONG', 'Pole kontaktowe może mieć maksymalnie 255 znaków.');
            }
        }

        if ($email === '' && $phone === '' && $telegram === '' && $instagram === '' && $facebook === '') {
            throw new ApiException(400, 'MISSING_CONTACT', 'Podaj co najmniej jedną formę kontaktu (Telegram, email, telefon, Instagram lub Facebook).');
        }

        if ($email !== '' && filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
            throw new ApiException(400, 'INVALID_EMAIL', 'Podany adres e-mail ma nieprawidłowy format.');
        }

        if (mb_strlen($notes, 'UTF-8') > 5000) {
            throw new ApiException(400, 'NOTES_TOO_LONG', 'Notatka ogólna może mieć maksymalnie 5000 znaków.');
        }

        $itemsRaw = $body['items'] ?? null;
        if (!is_array($itemsRaw) || $itemsRaw === [] || count($itemsRaw) > 5000) {
            throw new ApiException(400, 'INVALID_ITEMS', 'Wybierz od 1 do 5000 zdjęć.');
        }

        $items = [];
        $seenIds = [];
        foreach ($itemsRaw as $entry) {
            if (!is_array($entry)) {
                throw new ApiException(400, 'INVALID_ITEMS', 'Każdy element wyboru musi być obiektem.');
            }
            $photoId = filter_var($entry['photoId'] ?? null, FILTER_VALIDATE_INT);
            if (!is_int($photoId) || $photoId <= 0) {
                throw new ApiException(400, 'INVALID_PHOTO_ID', 'Każdy wybrany element musi zawierać poprawne photoId.');
            }
            if (isset($seenIds[$photoId])) {
                throw new ApiException(400, 'DUPLICATE_PHOTO_ID', 'Wykryto zduplikowane photoId na liście wyboru.');
            }
            $seenIds[$photoId] = true;

            $originalName = trim(Request::scalarString($entry, 'originalName'));
            if (mb_strlen($originalName, 'UTF-8') > 255) {
                throw new ApiException(400, 'INVALID_ORIGINAL_NAME', 'Nazwa pliku może mieć maksymalnie 255 znaków.');
            }

            $note = trim(Request::scalarString($entry, 'note'));
            if (mb_strlen($note, 'UTF-8') > 1000) {
                throw new ApiException(400, 'ITEM_NOTE_TOO_LONG', 'Komentarz do zdjęcia może mieć maksymalnie 1000 znaków.');
            }

            $items[] = [
                'photoId' => $photoId,
                'originalName' => $originalName,
                'note' => $note,
            ];
        }

        return [
            'client' => [
                'name' => $name,
                'email' => $email,
                'phone' => $phone,
                'telegram' => $telegram,
                'instagram' => $instagram,
                'facebook' => $facebook,
                'notes' => $notes,
            ],
            'items' => $items,
        ];
    }
}
