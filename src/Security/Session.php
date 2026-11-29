<?php

declare(strict_types=1);

namespace PhotoProofing\Security;

final class Session
{
    private bool $started = false;

    public function start(): void
    {
        if ($this->started || session_status() === PHP_SESSION_ACTIVE) {
            $this->started = true;
            return;
        }

        $isHttps = !empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off';
        session_name('pp_v2_sess');
        session_set_cookie_params([
            'lifetime' => 0,
            'path' => '/',
            'domain' => '',
            'secure' => $isHttps,
            'httponly' => true,
            'samesite' => 'Lax',
        ]);
        ini_set('session.use_strict_mode', '1');
        session_start();
        $this->started = true;
    }

    public function regenerate(): void
    {
        $this->start();
        session_regenerate_id(true);
    }

    public function isAdmin(): bool
    {
        $this->start();
        return ($_SESSION['admin_logged_in'] ?? false) === true;
    }

    public function setAdmin(string $vaultKeyHex, string $authEpoch = ''): void
    {
        $this->start();
        $_SESSION['admin_logged_in'] = true;
        $_SESSION['vault_key'] = $vaultKeyHex;
        $_SESSION['admin_auth_epoch'] = $authEpoch;
    }

    public function clearAdmin(): void
    {
        $this->start();
        unset($_SESSION['admin_logged_in'], $_SESSION['vault_key'], $_SESSION['admin_auth_epoch'], $_SESSION['csrf_token']);
        session_regenerate_id(true);
    }

    public function getAdminAuthEpoch(): string
    {
        $this->start();
        $val = $_SESSION['admin_auth_epoch'] ?? '';
        return is_string($val) ? $val : '';
    }

    public function setAdminAuthEpoch(string $epoch): void
    {
        $this->start();
        $_SESSION['admin_auth_epoch'] = $epoch;
    }

    public function getVaultKeyHex(): ?string
    {
        $this->start();
        $val = $_SESSION['vault_key'] ?? null;
        return is_string($val) && $val !== '' ? $val : null;
    }

    public function setVaultKeyHex(string $hex): void
    {
        $this->start();
        $_SESSION['vault_key'] = $hex;
    }

    public function isAlbumUnlocked(int $albumId, string $passwordHash): bool
    {
        $this->start();
        $unlocked = $_SESSION['unlocked_albums'] ?? [];
        if (!is_array($unlocked)) {
            return false;
        }
        $stored = $unlocked[$albumId] ?? null;
        if (!is_string($stored) || $stored === '') {
            return false;
        }
        return hash_equals($stored, hash('sha256', $passwordHash));
    }

    public function unlockAlbum(int $albumId, string $passwordHash): void
    {
        $this->start();
        if (!isset($_SESSION['unlocked_albums']) || !is_array($_SESSION['unlocked_albums'])) {
            $_SESSION['unlocked_albums'] = [];
        }
        $_SESSION['unlocked_albums'][$albumId] = hash('sha256', $passwordHash);
    }

    public function lockAlbum(int $albumId): void
    {
        $this->start();
        if (isset($_SESSION['unlocked_albums']) && is_array($_SESSION['unlocked_albums'])) {
            unset($_SESSION['unlocked_albums'][$albumId]);
        }
    }

    public function get(string $key, mixed $default = null): mixed
    {
        $this->start();
        return $_SESSION[$key] ?? $default;
    }

    public function set(string $key, mixed $value): void
    {
        $this->start();
        $_SESSION[$key] = $value;
    }

    public function close(): void
    {
        if (session_status() === PHP_SESSION_ACTIVE) {
            session_write_close();
        }
        $this->started = false;
    }
}
