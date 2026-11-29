<?php

declare(strict_types=1);

namespace PhotoProofing\Controllers;

use PhotoProofing\Database;
use PhotoProofing\Http\ApiException;
use PhotoProofing\Http\Request;
use PhotoProofing\Http\Response;
use PhotoProofing\Security\Csrf;
use PhotoProofing\Security\RateLimiter;
use PhotoProofing\Security\Session;
use PhotoProofing\Security\VaultCrypto;
use PhotoProofing\Services\AuditLogger;
use PhotoProofing\Services\SettingsService;

final class AuthController
{
    public function __construct(
        private readonly Database $db,
        private readonly Session $session,
        private readonly RateLimiter $rateLimiter,
        private readonly SettingsService $settings,
        private readonly AuditLogger $logger
    ) {
    }

    public function me(Request $request): Response
    {
        $this->session->start();
        return Response::json([
            'authenticated' => $this->session->isAdmin(),
            'csrfToken' => Csrf::token($this->session),
            'hasVaultKey' => $this->session->getVaultKeyHex() !== null,
        ]);
    }

    public function login(Request $request): Response
    {
        if (!$this->settings->isInstalled()) {
            throw new ApiException(503, 'NOT_INSTALLED', 'System wymaga najpierw konfiguracji początkowej.');
        }

        $ip = $request->ip();
        $limit = $this->rateLimiter->hit('admin_login', $ip, 5, 300);
        if (!$limit['allowed']) {
            throw new ApiException(
                429,
                'RATE_LIMITED',
                'Zbyt wiele nieudanych prób logowania. Spróbuj ponownie za chwilę.',
                ['retryAfter' => $limit['retryAfter']],
                ['Retry-After' => (string) $limit['retryAfter']]
            );
        }

        $body = $request->json();
        $password = Request::scalarString($body, 'password');
        $hash = $this->settings->get('ADMIN_PASSWORD_HASH');

        if ($password === '' || $hash === '' || !password_verify($password, $hash)) {
            $this->logger->log('warning', 'Nieudane logowanie administratora', 'auth', null, $ip);
            throw new ApiException(401, 'INVALID_CREDENTIALS', 'Nieprawidłowe hasło administratora.');
        }

        $this->rateLimiter->clear('admin_login', $ip);
        $this->session->regenerate();

        $vaultSalt = $this->settings->get('VAULT_SALT');
        if ($vaultSalt === '') {
            $vaultSalt = bin2hex(random_bytes(32));
            $this->settings->setMany(['VAULT_SALT' => $vaultSalt]);
        }

        $authEpoch = $this->settings->get('ADMIN_AUTH_EPOCH');
        if ($authEpoch === '') {
            $authEpoch = bin2hex(random_bytes(8));
            $this->settings->setMany(['ADMIN_AUTH_EPOCH' => $authEpoch]);
        }

        $vaultKeyHex = bin2hex(VaultCrypto::deriveKey($password, $vaultSalt));
        $this->session->setAdmin($vaultKeyHex, $authEpoch);
        $csrf = Csrf::token($this->session);

        $this->logger->log('info', 'Zalogowano administratora', 'admin', null, $ip);

        return Response::json([
            'authenticated' => true,
            'csrfToken' => $csrf,
            'hasVaultKey' => true,
        ]);
    }

    public function logout(Request $request): Response
    {
        $this->session->start();
        if ($this->session->isAdmin() && !Csrf::verify($this->session, $request)) {
            throw new ApiException(403, 'INVALID_CSRF', 'Nieprawidłowy lub brakujący token CSRF.');
        }

        $this->session->clearAdmin();
        return Response::json([
            'authenticated' => false,
            'csrfToken' => Csrf::token($this->session),
        ]);
    }

    public function unlockAlbum(Request $request, array $params): Response
    {
        $slug = (string) ($params['slug'] ?? '');
        if (preg_match('/\A[a-zA-Z0-9_-]{1,128}\z/', $slug) !== 1) {
            throw new ApiException(400, 'INVALID_SLUG', 'Nieprawidłowy identyfikator albumu.');
        }

        $stmt = $this->db->pdo()->prepare('SELECT id, password_hash FROM albums WHERE slug = ?');
        $stmt->execute([$slug]);
        $album = $stmt->fetch();

        if (!$album) {
            throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
        }

        $albumId = (int) $album['id'];
        $passwordHash = $album['password_hash'];

        if ($passwordHash === null || $passwordHash === '') {
            return Response::json([
                'unlocked' => true,
                'requiresPassword' => false,
            ]);
        }

        $ip = $request->ip();
        $bucket = 'album_unlock:' . $slug;
        $limit = $this->rateLimiter->hit($bucket, $ip, 8, 300);
        if (!$limit['allowed']) {
            throw new ApiException(
                429,
                'RATE_LIMITED',
                'Zbyt wiele prób wpisania hasła do albumu. Spróbuj ponownie później.',
                ['retryAfter' => $limit['retryAfter']],
                ['Retry-After' => (string) $limit['retryAfter']]
            );
        }

        $body = $request->json();
        $password = Request::scalarString($body, 'password');
        if ($password === '' || !password_verify($password, (string) $passwordHash)) {
            throw new ApiException(401, 'INVALID_ALBUM_PASSWORD', 'Nieprawidłowe hasło do albumu.');
        }

        $this->rateLimiter->clear($bucket, $ip);
        $this->session->unlockAlbum($albumId, (string) $passwordHash);

        return Response::json([
            'unlocked' => true,
            'requiresPassword' => true,
        ]);
    }

    public function lockAlbum(Request $request, array $params): Response
    {
        $slug = (string) ($params['slug'] ?? '');
        if (preg_match('/\A[a-zA-Z0-9_-]{1,128}\z/', $slug) !== 1) {
            throw new ApiException(400, 'INVALID_SLUG', 'Nieprawidłowy identyfikator albumu.');
        }

        $stmt = $this->db->pdo()->prepare('SELECT id FROM albums WHERE slug = ?');
        $stmt->execute([$slug]);
        $album = $stmt->fetch();

        if (!$album) {
            throw new ApiException(404, 'ALBUM_NOT_FOUND', 'Album nie istnieje.');
        }

        $this->session->lockAlbum((int) $album['id']);
        return Response::json(['unlocked' => false]);
    }
}
