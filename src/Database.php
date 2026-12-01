<?php

declare(strict_types=1);

namespace PhotoProofing;

use PDO;

final class Database
{
    private const int CURRENT_SCHEMA_VERSION = 6;

    private PDO $pdo;
    private int $txDepth = 0;

    public function __construct(private readonly Config $config)
    {
        $this->config->ensureStorageDirs();

        $this->pdo = new PDO('sqlite:' . $this->config->dbPath(), null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);

        $this->pdo->exec('PRAGMA journal_mode = WAL;');
        $this->pdo->exec('PRAGMA foreign_keys = ON;');
        $this->pdo->exec('PRAGMA busy_timeout = 5000;');
        $this->pdo->exec('PRAGMA synchronous = NORMAL;');

        $this->migrateIfNeeded();
    }

    public function pdo(): PDO
    {
        return $this->pdo;
    }

    /**
     * @template T
     * @param callable(PDO): T $fn
     * @return T
     */
    public function transaction(callable $fn): mixed
    {
        $depth = $this->txDepth;
        if ($depth === 0) {
            $this->pdo->exec('BEGIN IMMEDIATE');
        } else {
            $this->pdo->exec('SAVEPOINT sp_' . $depth);
        }
        $this->txDepth++;

        try {
            $result = $fn($this->pdo);
            $this->txDepth--;
            if ($depth === 0) {
                $this->pdo->exec('COMMIT');
            } else {
                $this->pdo->exec('RELEASE SAVEPOINT sp_' . $depth);
            }
            return $result;
        } catch (\Throwable $e) {
            $this->txDepth--;
            try {
                if ($depth === 0) {
                    $this->pdo->exec('ROLLBACK');
                } else {
                    $this->pdo->exec('ROLLBACK TO SAVEPOINT sp_' . $depth);
                    $this->pdo->exec('RELEASE SAVEPOINT sp_' . $depth);
                }
            } catch (\Throwable) {
                // Ignore rollback failure when propagating original exception
            }
            throw $e;
        }
    }

    public function nowUtc(): string
    {
        return gmdate('Y-m-d\TH:i:s\Z');
    }

    private function migrateIfNeeded(): void
    {
        $version = (int) $this->pdo->query('PRAGMA user_version')->fetchColumn();
        if ($version >= self::CURRENT_SCHEMA_VERSION) {
            return;
        }

        $this->transaction(function (PDO $pdo): void {
            $current = (int) $pdo->query('PRAGMA user_version')->fetchColumn();
            if ($current < 1) {
                $this->applyV1($pdo);
            }
            if ($current < 2) {
                $this->applyV2($pdo);
            }
            if ($current < 3) {
                $this->applyV3($pdo);
            }
            if ($current < 4) {
                $this->applyV4($pdo);
            }
            if ($current < 5) {
                $this->applyV5($pdo);
            }
            if ($current < 6) {
                $this->applyV6($pdo);
            }
        });
    }

    private function applyV6(PDO $pdo): void
    {
        $pdo->exec(<<<'SQL'
            CREATE TABLE IF NOT EXISTS pending_vault_keys (
                key_hash TEXT PRIMARY KEY,
                encrypted_data TEXT NOT NULL,
                iv TEXT NOT NULL,
                tag TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
        SQL);

        $stmt = $pdo->prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)');
        $stmt->execute([6, $this->nowUtc()]);

        $pdo->exec('PRAGMA user_version = 6;');
    }

    private function applyV5(PDO $pdo): void
    {
        $albumCols = $pdo->query('PRAGMA table_info(albums)')->fetchAll();
        $hasWrappedKey = false;
        foreach ($albumCols as $col) {
            if (($col['name'] ?? '') === 'worker_wrapped_key') {
                $hasWrappedKey = true;
                break;
            }
        }
        if (!$hasWrappedKey) {
            $pdo->exec('ALTER TABLE albums ADD COLUMN worker_wrapped_key TEXT NULL');
        }

        $photoCols = $pdo->query('PRAGMA table_info(photos)')->fetchAll();
        $photoColNames = array_map(static fn (array $col): string => (string) ($col['name'] ?? ''), $photoCols);

        if (!in_array('ai_status', $photoColNames, true)) {
            $pdo->exec("ALTER TABLE photos ADD COLUMN ai_status TEXT NOT NULL DEFAULT 'pending'");
        }
        if (!in_array('ai_claimed_at', $photoColNames, true)) {
            $pdo->exec('ALTER TABLE photos ADD COLUMN ai_claimed_at TEXT NULL');
        }
        if (!in_array('ai_error', $photoColNames, true)) {
            $pdo->exec('ALTER TABLE photos ADD COLUMN ai_error TEXT NULL');
        }

        $pdo->exec('CREATE INDEX IF NOT EXISTS idx_photos_ai_status ON photos(ai_status, id)');

        $stmt = $pdo->prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)');
        $stmt->execute([5, $this->nowUtc()]);

        $pdo->exec('PRAGMA user_version = 5;');
    }

    private function applyV4(PDO $pdo): void
    {
        $cols = $pdo->query('PRAGMA table_info(albums)')->fetchAll();
        $hasSortMode = false;
        foreach ($cols as $col) {
            if (($col['name'] ?? '') === 'sort_mode') {
                $hasSortMode = true;
                break;
            }
        }
        if (!$hasSortMode) {
            $pdo->exec("ALTER TABLE albums ADD COLUMN sort_mode TEXT NOT NULL DEFAULT 'name_asc'");
        }

        $stmt = $pdo->prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)');
        $stmt->execute([4, $this->nowUtc()]);

        $pdo->exec('PRAGMA user_version = 4;');
    }

    private function applyV3(PDO $pdo): void
    {
        $cols = $pdo->query('PRAGMA table_info(albums)')->fetchAll();
        $hasAllowZip = false;
        foreach ($cols as $col) {
            if (($col['name'] ?? '') === 'allow_zip_download') {
                $hasAllowZip = true;
                break;
            }
        }
        if (!$hasAllowZip) {
            $pdo->exec('ALTER TABLE albums ADD COLUMN allow_zip_download INTEGER NOT NULL DEFAULT 0');
        }

        $stmt = $pdo->prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)');
        $stmt->execute([3, $this->nowUtc()]);

        $pdo->exec('PRAGMA user_version = 3;');
    }

    private function applyV2(PDO $pdo): void
    {
        $cols = $pdo->query('PRAGMA table_info(albums)')->fetchAll();
        $hasSensitive = false;
        foreach ($cols as $col) {
            if (($col['name'] ?? '') === 'is_sensitive') {
                $hasSensitive = true;
                break;
            }
        }
        if (!$hasSensitive) {
            $pdo->exec('ALTER TABLE albums ADD COLUMN is_sensitive INTEGER NOT NULL DEFAULT 0');
        }

        $stmt = $pdo->prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)');
        $stmt->execute([2, $this->nowUtc()]);

        $pdo->exec('PRAGMA user_version = 2;');
    }

    private function applyV1(PDO $pdo): void
    {
        $pdo->exec(<<<'SQL'
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                applied_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS albums (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                slug TEXT NOT NULL UNIQUE,
                internal_name TEXT NOT NULL,
                public_title TEXT NOT NULL,
                encryption_key_hash TEXT NULL,
                password_hash TEXT NULL,
                cover_photo_id INTEGER NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS photos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
                storage_name TEXT NOT NULL UNIQUE,
                encrypted_meta TEXT NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0,
                file_size_full INTEGER NOT NULL DEFAULT 0,
                file_size_thumb INTEGER NOT NULL DEFAULT 0,
                taken_at TEXT NULL,
                meta_version INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS selections (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
                client_name TEXT NOT NULL,
                client_email TEXT NOT NULL DEFAULT '',
                client_phone TEXT NOT NULL DEFAULT '',
                client_telegram TEXT NOT NULL DEFAULT '',
                client_instagram TEXT NOT NULL DEFAULT '',
                client_facebook TEXT NOT NULL DEFAULT '',
                client_notes TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'processing', 'completed')),
                ip_address TEXT NOT NULL DEFAULT '',
                telegram_notified INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS selection_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                selection_id INTEGER NOT NULL REFERENCES selections(id) ON DELETE CASCADE,
                photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
                storage_name TEXT NOT NULL,
                original_name TEXT NOT NULL DEFAULT '',
                note TEXT NOT NULL DEFAULT '',
                UNIQUE(selection_id, photo_id)
            );

            CREATE TABLE IF NOT EXISTS admin_vault (
                key_hash TEXT PRIMARY KEY,
                encrypted_data TEXT NOT NULL,
                iv TEXT NOT NULL,
                tag TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS api_tokens (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                token_prefix TEXT NOT NULL,
                token_hash TEXT NOT NULL UNIQUE,
                scopes TEXT NOT NULL,
                last_used_at TEXT NULL,
                expires_at TEXT NULL,
                revoked_at TEXT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS rate_limits (
                bucket TEXT NOT NULL,
                ip TEXT NOT NULL,
                attempts INTEGER NOT NULL,
                window_start INTEGER NOT NULL,
                PRIMARY KEY (bucket, ip)
            );

            CREATE TABLE IF NOT EXISTS audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                level TEXT NOT NULL,
                event TEXT NOT NULL,
                actor TEXT NOT NULL DEFAULT 'system',
                details TEXT NULL,
                ip_address TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_photos_album_sort ON photos(album_id, sort_order, id);
            CREATE INDEX IF NOT EXISTS idx_selections_album_created ON selections(album_id, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_selection_items_sel ON selection_items(selection_id);
            CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
        SQL);

        $stmt = $pdo->prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)');
        $stmt->execute([1, $this->nowUtc()]);

        $pdo->exec('PRAGMA user_version = 1;');
    }
}
