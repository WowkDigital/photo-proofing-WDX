<?php

declare(strict_types=1);

namespace PhotoProofing\Security;

use PhotoProofing\Database;

final class ApiTokenAuth
{
    public const array ALLOWED_SCOPES = [
        'albums:read',
        'albums:write',
        'photos:read',
        'photos:write',
        'selections:read',
        'selections:write',
        'settings:read',
        '*',
    ];

    public function __construct(private readonly Database $db)
    {
    }

    /**
     * @param list<string> $scopes
     * @return array{id: int, name: string, tokenPrefix: string, token: string, scopes: list<string>, expiresAt: ?string, createdAt: string}
     */
    public function create(string $name, array $scopes, ?string $expiresAt = null): array
    {
        $cleanScopes = $this->validateScopes($scopes);
        $plaintext = 'ppk_' . bin2hex(random_bytes(24));
        $prefix = substr($plaintext, 0, 12);
        $hash = hash('sha256', $plaintext);
        $now = $this->db->nowUtc();

        $stmt = $this->db->pdo()->prepare(
            'INSERT INTO api_tokens (name, token_prefix, token_hash, scopes, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        );
        $stmt->execute([
            $name,
            $prefix,
            $hash,
            json_encode($cleanScopes, JSON_THROW_ON_ERROR),
            $expiresAt,
            $now,
        ]);

        return [
            'id' => (int) $this->db->pdo()->lastInsertId(),
            'name' => $name,
            'tokenPrefix' => $prefix,
            'token' => $plaintext,
            'scopes' => $cleanScopes,
            'expiresAt' => $expiresAt,
            'createdAt' => $now,
        ];
    }

    /**
     * @return array{id: int, name: string, scopes: list<string>}|null
     */
    public function authenticate(string $bearerToken): ?array
    {
        if (!str_starts_with($bearerToken, 'ppk_') || strlen($bearerToken) < 20) {
            return null;
        }

        $hash = hash('sha256', $bearerToken);
        $stmt = $this->db->pdo()->prepare(
            'SELECT id, name, scopes, expires_at, revoked_at FROM api_tokens WHERE token_hash = ?'
        );
        $stmt->execute([$hash]);
        $row = $stmt->fetch();

        if (!$row || $row['revoked_at'] !== null) {
            return null;
        }

        if ($row['expires_at'] !== null && strcmp((string) $row['expires_at'], $this->db->nowUtc()) <= 0) {
            return null;
        }

        $scopes = json_decode((string) $row['scopes'], true);
        if (!is_array($scopes)) {
            $scopes = [];
        }

        $upd = $this->db->pdo()->prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?');
        $upd->execute([$this->db->nowUtc(), (int) $row['id']]);

        return [
            'id' => (int) $row['id'],
            'name' => (string) $row['name'],
            'scopes' => array_values(array_filter($scopes, 'is_string')),
        ];
    }

    /**
     * @param array{id: int, name: string, scopes: list<string>} $tokenInfo
     */
    public function hasScope(array $tokenInfo, string $requiredScope): bool
    {
        if (in_array('*', $tokenInfo['scopes'], true)) {
            return true;
        }
        return in_array($requiredScope, $tokenInfo['scopes'], true);
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function listAll(): array
    {
        $rows = $this->db->pdo()
            ->query('SELECT id, name, token_prefix, scopes, last_used_at, expires_at, revoked_at, created_at FROM api_tokens ORDER BY id DESC')
            ->fetchAll();

        return array_map(static function (array $row): array {
            $scopes = json_decode((string) $row['scopes'], true);
            return [
                'id' => (int) $row['id'],
                'name' => (string) $row['name'],
                'tokenPrefix' => (string) $row['token_prefix'],
                'scopes' => is_array($scopes) ? array_values($scopes) : [],
                'lastUsedAt' => $row['last_used_at'],
                'expiresAt' => $row['expires_at'],
                'revokedAt' => $row['revoked_at'],
                'createdAt' => (string) $row['created_at'],
            ];
        }, $rows);
    }

    public function revoke(int $id): bool
    {
        $stmt = $this->db->pdo()->prepare(
            'UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'
        );
        $stmt->execute([$this->db->nowUtc(), $id]);
        if ($stmt->rowCount() > 0) {
            return true;
        }
        $check = $this->db->pdo()->prepare('SELECT id FROM api_tokens WHERE id = ?');
        $check->execute([$id]);
        return $check->fetch() !== false;
    }

    /**
     * @param list<string> $scopes
     * @return list<string>
     */
    private function validateScopes(array $scopes): array
    {
        $clean = [];
        foreach ($scopes as $scope) {
            if (!is_string($scope) || !in_array($scope, self::ALLOWED_SCOPES, true)) {
                throw new \InvalidArgumentException('Nieprawidłowy zakres uprawnień tokena: ' . (is_string($scope) ? $scope : 'invalid'));
            }
            if (!in_array($scope, $clean, true)) {
                $clean[] = $scope;
            }
        }
        if ($clean === []) {
            throw new \InvalidArgumentException('Token musi posiadać co najmniej jeden zakres uprawnień.');
        }
        return $clean;
    }
}
