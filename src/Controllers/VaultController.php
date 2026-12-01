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
use PhotoProofing\Services\SettingsService;

final class VaultController
{
    public function __construct(
        private readonly Database $db,
        private readonly AuthGuard $guard,
        private readonly Session $session,
        private readonly SettingsService $settings
    ) {
    }

    public function index(Request $request): Response
    {
        $this->guard->requireAdminSessionOnly($request, false);
        $rawKey = $this->requireVaultRawKey();
        $this->promotePendingKeys($rawKey);

        $rows = $this->db->pdo()->query('SELECT key_hash, encrypted_data, iv, tag FROM admin_vault')->fetchAll();
        $keys = [];
        foreach ($rows as $row) {
            $decrypted = VaultCrypto::decrypt(
                (string) $row['encrypted_data'],
                (string) $row['iv'],
                (string) $row['tag'],
                $rawKey
            );
            if ($decrypted !== null) {
                $keys[(string) $row['key_hash']] = $decrypted;
            }
        }

        return Response::json(['keys' => $keys]);
    }

    public function store(Request $request): Response
    {
        $this->guard->requireAdminSessionOnly($request, true);
        $rawKey = $this->requireVaultRawKey();
        $body = $request->json();

        $rawInput = Request::scalarString($body, 'key');
        try {
            $canonical = VaultCrypto::canonicalizeKey($rawInput);
        } catch (\InvalidArgumentException $e) {
            throw new ApiException(400, 'INVALID_ENCRYPTION_KEY', $e->getMessage());
        }

        $enc = VaultCrypto::encrypt($canonical['base64'], $rawKey);
        $now = $this->db->nowUtc();

        $stmt = $this->db->pdo()->prepare(
            'INSERT INTO admin_vault (key_hash, encrypted_data, iv, tag, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(key_hash) DO UPDATE SET
                 encrypted_data = excluded.encrypted_data,
                 iv = excluded.iv,
                 tag = excluded.tag,
                 updated_at = excluded.updated_at'
        );
        $stmt->execute([
            $canonical['hash'],
            $enc['encrypted'],
            $enc['iv'],
            $enc['tag'],
            $now,
            $now,
        ]);

        return Response::json([
            'keyHash' => $canonical['hash'],
            'key' => $canonical['base64'],
        ], 201);
    }

    public function delete(Request $request, array $params): Response
    {
        $this->guard->requireAdminSessionOnly($request, true);
        $keyHash = strtolower((string) ($params['keyHash'] ?? ''));

        if (preg_match('/\A[a-f0-9]{64}\z/', $keyHash) !== 1) {
            throw new ApiException(400, 'INVALID_KEY_HASH', 'Nieprawidłowy format keyHash.');
        }

        $stmt = $this->db->pdo()->prepare('DELETE FROM admin_vault WHERE key_hash = ?');
        $stmt->execute([$keyHash]);

        if ($stmt->rowCount() === 0) {
            throw new ApiException(404, 'VAULT_KEY_NOT_FOUND', 'Klucz nie istnieje w sejfie.');
        }

        return Response::json(['deleted' => true, 'keyHash' => $keyHash]);
    }

    private function requireVaultRawKey(): string
    {
        $hex = $this->session->getVaultKeyHex();
        if ($hex === null || strlen($hex) !== 64 || !ctype_xdigit($hex)) {
            throw new ApiException(409, 'VAULT_LOCKED', 'Sejf kluczy jest zablokowany. Zaloguj się ponownie.');
        }
        $raw = hex2bin($hex);
        if ($raw === false || strlen($raw) !== 32) {
            throw new ApiException(409, 'VAULT_LOCKED', 'Nieprawidłowy klucz sejfu w sesji.');
        }
        return $raw;
    }

    private function promotePendingKeys(string $rawVaultKey): void
    {
        $pending = $this->db->pdo()->query('SELECT key_hash, encrypted_data, iv, tag FROM pending_vault_keys')->fetchAll();
        if ($pending === []) {
            return;
        }

        $vaultSalt = $this->settings->get('VAULT_SALT');
        $adminHash = $this->settings->get('ADMIN_PASSWORD_HASH');
        if ($vaultSalt === '' || $adminHash === '') {
            return;
        }

        $bridgeKey = VaultCrypto::deriveBridgeKey($vaultSalt, $adminHash);
        $now = $this->db->nowUtc();

        $this->db->transaction(static function (PDO $pdo) use ($pending, $bridgeKey, $rawVaultKey, $now): void {
            $upsert = $pdo->prepare(
                'INSERT INTO admin_vault (key_hash, encrypted_data, iv, tag, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(key_hash) DO UPDATE SET
                     encrypted_data = excluded.encrypted_data,
                     iv = excluded.iv,
                     tag = excluded.tag,
                     updated_at = excluded.updated_at'
            );
            $del = $pdo->prepare('DELETE FROM pending_vault_keys WHERE key_hash = ?');

            foreach ($pending as $row) {
                $keyHash = (string) $row['key_hash'];
                $plainBase64 = VaultCrypto::decrypt(
                    (string) $row['encrypted_data'],
                    (string) $row['iv'],
                    (string) $row['tag'],
                    $bridgeKey
                );
                if ($plainBase64 !== null) {
                    $enc = VaultCrypto::encrypt($plainBase64, $rawVaultKey);
                    $upsert->execute([$keyHash, $enc['encrypted'], $enc['iv'], $enc['tag'], $now, $now]);
                }
                $del->execute([$keyHash]);
            }
        });
    }
}
