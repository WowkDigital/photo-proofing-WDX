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
use PhotoProofing\Services\AuditLogger;
use PhotoProofing\Services\SettingsService;

final class SystemController
{
    public function __construct(
        private readonly Config $config,
        private readonly Database $db,
        private readonly SettingsService $settings,
        private readonly AuthGuard $guard,
        private readonly AuditLogger $logger
    ) {
    }

    public function status(Request $request): Response
    {
        return Response::json([
            'installed' => $this->settings->isInstalled(),
            'phpVersion' => PHP_VERSION,
            'version' => '2.0.0',
        ]);
    }

    public function setup(Request $request): Response
    {
        $body = $request->json();
        $galleryTitle = trim(Request::scalarString($body, 'galleryTitle', 'Galeria Zdjęć'));
        $adminPassword = Request::scalarString($body, 'adminPassword');

        if ($galleryTitle === '' || mb_strlen($galleryTitle, 'UTF-8') > 150) {
            throw new ApiException(400, 'INVALID_TITLE', 'Tytuł galerii musi mieć od 1 do 150 znaków.');
        }
        if (strlen($adminPassword) < 8) {
            throw new ApiException(400, 'WEAK_PASSWORD', 'Hasło administratora musi mieć co najmniej 8 znaków.');
        }

        $vaultSalt = bin2hex(random_bytes(32));
        $authEpoch = bin2hex(random_bytes(8));
        $passwordHash = password_hash($adminPassword, PASSWORD_DEFAULT);
        $now = $this->db->nowUtc();

        $pairs = [
            'GALLERY_TITLE' => $galleryTitle,
            'ADMIN_PASSWORD_HASH' => $passwordHash,
            'ADMIN_AUTH_EPOCH' => $authEpoch,
            'VAULT_SALT' => $vaultSalt,
            'CONTACT_TELEGRAM' => trim(Request::scalarString($body, 'contactTelegram')),
            'CONTACT_WHATSAPP' => trim(Request::scalarString($body, 'contactWhatsapp')),
            'CONTACT_INSTAGRAM' => trim(Request::scalarString($body, 'contactInstagram')),
            'CONTACT_FACEBOOK' => trim(Request::scalarString($body, 'contactFacebook')),
            'CONTACT_SIGNAL' => trim(Request::scalarString($body, 'contactSignal')),
            'TELEGRAM_BOT_ENABLED' => !empty($body['telegramBotEnabled']) ? '1' : '0',
            'TELEGRAM_BOT_TOKEN' => trim(Request::scalarString($body, 'telegramBotToken')),
            'TELEGRAM_CHAT_ID' => trim(Request::scalarString($body, 'telegramChatId')),
        ];

        $this->db->transaction(static function (PDO $pdo) use ($pairs, $now): void {
            $exists = $pdo->query("SELECT 1 FROM settings WHERE key = 'ADMIN_PASSWORD_HASH' LIMIT 1")->fetchColumn();
            if ($exists !== false) {
                throw new ApiException(409, 'ALREADY_INSTALLED', 'Aplikacja została już zainstalowana.');
            }

            $stmt = $pdo->prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)');
            foreach ($pairs as $key => $val) {
                $stmt->execute([$key, $val, $now]);
            }
        });

        $this->logger->log('info', 'Zainicjalizowano system Photo Proofing v2', 'setup', null, $request->ip());

        return Response::json([
            'installed' => true,
            'galleryTitle' => $galleryTitle,
        ], 201);
    }

    public function diagnostics(Request $request): Response
    {
        $this->guard->requireAdminOrToken($request, 'settings:read');

        $pdo = $this->db->pdo();
        $requiredExtensions = ['pdo_sqlite', 'sqlite3', 'openssl', 'curl', 'gd', 'mbstring'];
        $extensions = [];
        foreach ($requiredExtensions as $ext) {
            $extensions[$ext] = extension_loaded($ext);
        }

        $dirs = [
            'storage' => is_writable($this->config->storageDir),
            'data' => is_writable($this->config->dataDir()),
            'photos' => is_writable($this->config->photosRootDir()),
            'logs' => is_writable($this->config->logsDir()),
        ];

        $integrity = (string) $pdo->query('PRAGMA integrity_check')->fetchColumn();
        $journalMode = (string) $pdo->query('PRAGMA journal_mode')->fetchColumn();

        $counts = [
            'albums' => (int) $pdo->query('SELECT COUNT(*) FROM albums')->fetchColumn(),
            'photos' => (int) $pdo->query('SELECT COUNT(*) FROM photos')->fetchColumn(),
            'selections' => (int) $pdo->query('SELECT COUNT(*) FROM selections')->fetchColumn(),
            'apiTokens' => (int) $pdo->query('SELECT COUNT(*) FROM api_tokens WHERE revoked_at IS NULL')->fetchColumn(),
            'vaultKeys' => (int) $pdo->query('SELECT COUNT(*) FROM admin_vault')->fetchColumn(),
        ];

        $logs = $pdo->query(
            'SELECT id, level, event, actor, details, ip_address, created_at FROM audit_logs ORDER BY id DESC LIMIT 50'
        )->fetchAll();

        return Response::json([
            'phpVersion' => PHP_VERSION,
            'ini' => [
                'uploadMaxFilesize' => (string) ini_get('upload_max_filesize'),
                'postMaxSize' => (string) ini_get('post_max_size'),
                'memoryLimit' => (string) ini_get('memory_limit'),
                'maxFileUploads' => (string) ini_get('max_file_uploads'),
            ],
            'extensions' => $extensions,
            'writableDirs' => $dirs,
            'sqlite' => [
                'journalMode' => $journalMode,
                'integrityCheck' => $integrity,
                'dbSizeBytes' => is_file($this->config->dbPath()) ? (int) filesize($this->config->dbPath()) : 0,
            ],
            'counts' => $counts,
            'recentLogs' => $logs,
        ]);
    }

    public function runTest(Request $request): Response
    {
        $this->guard->requireAdminSessionOnly($request, true);

        $this->db->transaction(static function (PDO $pdo): void {
            $stmt = $pdo->prepare('INSERT OR REPLACE INTO rate_limits (bucket, ip, attempts, window_start) VALUES (?, ?, ?, ?)');
            $stmt->execute(['__diag_test__', '127.0.0.1', 1, time()]);
            $del = $pdo->prepare('DELETE FROM rate_limits WHERE bucket = ? AND ip = ?');
            $del->execute(['__diag_test__', '127.0.0.1']);
        });

        $this->config->ensureStorageDirs();
        $probeFiles = [
            $this->config->photosRootDir() . DIRECTORY_SEPARATOR . '.diag_probe.tmp',
            $this->config->logsDir() . DIRECTORY_SEPARATOR . '.diag_probe.tmp',
        ];
        foreach ($probeFiles as $probe) {
            if (file_put_contents($probe, 'ok') === false) {
                throw new ApiException(500, 'STORAGE_WRITE_FAILED', 'Nie udało się zapisać pliku testowego: ' . $probe);
            }
            @unlink($probe);
        }

        return Response::json([
            'dbWrite' => true,
            'storageWrite' => true,
        ]);
    }
}
