<?php

declare(strict_types=1);

namespace PhotoProofing\Services;

use PDO;
use PhotoProofing\Database;
use PhotoProofing\Http\ApiException;
use PhotoProofing\Security\Session;
use PhotoProofing\Security\VaultCrypto;

final class SettingsService
{
    public const array DEFAULTS = [
        'GALLERY_TITLE' => 'Galeria Zdjęć',
        'CONTACT_TELEGRAM' => '',
        'CONTACT_WHATSAPP' => '',
        'CONTACT_INSTAGRAM' => '',
        'CONTACT_FACEBOOK' => '',
        'CONTACT_SIGNAL' => '',
        'TELEGRAM_BOT_ENABLED' => '0',
        'TELEGRAM_BOT_TOKEN' => '',
        'TELEGRAM_CHAT_ID' => '',
        'LITESPEED_INTERNAL_PREFIX' => '',
        'AI_WORKER_PUBLIC_KEY' => '',
        'AI_WEBHOOK_URL' => '',
        'AI_WEBHOOK_SECRET' => '',
        'AI_DEFAULT_QUALITY_THRESHOLD' => '0.45',
    ];

    public const array EDITABLE_KEYS = [
        'GALLERY_TITLE',
        'CONTACT_TELEGRAM',
        'CONTACT_WHATSAPP',
        'CONTACT_INSTAGRAM',
        'CONTACT_FACEBOOK',
        'CONTACT_SIGNAL',
        'TELEGRAM_BOT_ENABLED',
        'TELEGRAM_BOT_TOKEN',
        'TELEGRAM_CHAT_ID',
        'LITESPEED_INTERNAL_PREFIX',
        'AI_WORKER_PUBLIC_KEY',
        'AI_WEBHOOK_URL',
        'AI_WEBHOOK_SECRET',
        'AI_DEFAULT_QUALITY_THRESHOLD',
    ];

    public function __construct(private readonly Database $db)
    {
    }

    public function isInstalled(): bool
    {
        $stmt = $this->db->pdo()->prepare("SELECT 1 FROM settings WHERE key = 'ADMIN_PASSWORD_HASH' LIMIT 1");
        $stmt->execute();
        return $stmt->fetchColumn() !== false;
    }

    /**
     * @return array<string, string>
     */
    public function getAll(): array
    {
        $result = self::DEFAULTS;
        $rows = $this->db->pdo()->query('SELECT key, value FROM settings')->fetchAll();
        foreach ($rows as $row) {
            $result[(string) $row['key']] = (string) $row['value'];
        }
        return $result;
    }

    /**
     * @return array<string, string|bool|float>
     */
    public function getPublicSettingsView(): array
    {
        $all = $this->getAll();
        $view = [];
        foreach (self::EDITABLE_KEYS as $key) {
            if ($key === 'TELEGRAM_BOT_ENABLED') {
                $view['telegramBotEnabled'] = ($all[$key] ?? '0') === '1';
            } elseif ($key === 'AI_DEFAULT_QUALITY_THRESHOLD') {
                $rawThreshold = (float) ($all[$key] ?? '0.45');
                $view['aiDefaultQualityThreshold'] = max(0.0, min(1.0, $rawThreshold));
            } else {
                $view[$this->toCamelKey($key)] = $all[$key] ?? '';
            }
        }
        return $view;
    }

    public function get(string $key, string $default = ''): string
    {
        $stmt = $this->db->pdo()->prepare('SELECT value FROM settings WHERE key = ?');
        $stmt->execute([$key]);
        $val = $stmt->fetchColumn();
        return is_string($val) ? $val : $default;
    }

    /**
     * @param array<string, string> $pairs
     */
    public function setMany(array $pairs): void
    {
        $now = $this->db->nowUtc();
        $this->db->transaction(static function (PDO $pdo) use ($pairs, $now): void {
            $stmt = $pdo->prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)');
            foreach ($pairs as $k => $v) {
                $stmt->execute([$k, $v, $now]);
            }
        });
    }

    public function changeAdminPassword(string $currentPassword, string $newPassword, Session $session): void
    {
        if (strlen($newPassword) < 8) {
            throw new ApiException(400, 'WEAK_PASSWORD', 'Nowe hasło musi mieć co najmniej 8 znaków.');
        }

        $currentHash = $this->get('ADMIN_PASSWORD_HASH');
        if ($currentHash === '' || !password_verify($currentPassword, $currentHash)) {
            throw new ApiException(403, 'INVALID_CURRENT_PASSWORD', 'Obecne hasło administratora jest nieprawidłowe.');
        }

        $vaultSalt = $this->get('VAULT_SALT');
        if ($vaultSalt === '') {
            throw new ApiException(500, 'MISSING_VAULT_SALT', 'Brak soli sejfu w konfiguracji systemu.');
        }

        $newHash = password_hash($newPassword, PASSWORD_DEFAULT);
        $newVaultKey = VaultCrypto::deriveKey($newPassword, $vaultSalt);
        $newEpoch = bin2hex(random_bytes(8));
        $now = $this->db->nowUtc();

        $this->db->transaction(static function (PDO $pdo) use ($newHash, $newVaultKey, $newEpoch, $session, $now): void {
            $vaultEntries = $pdo->query('SELECT key_hash, encrypted_data, iv, tag FROM admin_vault')->fetchAll();

            if (count($vaultEntries) > 0) {
                $oldKeyHex = $session->getVaultKeyHex();
                if ($oldKeyHex === null || strlen($oldKeyHex) !== 64 || !ctype_xdigit($oldKeyHex)) {
                    throw new ApiException(
                        409,
                        'VAULT_KEY_MISSING',
                        'Brak klucza sejfu w sesji — zaloguj się ponownie przed zmianą hasła, aby nie utracić dostępu do zapisanych kluczy.'
                    );
                }
                $oldVaultKey = hex2bin($oldKeyHex);
                if ($oldVaultKey === false || strlen($oldVaultKey) !== 32) {
                    throw new ApiException(409, 'VAULT_KEY_INVALID', 'Nieprawidłowy klucz sejfu w sesji.');
                }

                $reEncryptedRows = [];
                foreach ($vaultEntries as $entry) {
                    $decrypted = VaultCrypto::decrypt(
                        (string) $entry['encrypted_data'],
                        (string) $entry['iv'],
                        (string) $entry['tag'],
                        $oldVaultKey
                    );
                    if ($decrypted === null) {
                        throw new ApiException(
                            409,
                            'VAULT_REENCRYPT_FAILED',
                            'Nie udało się odszyfrować wszystkich wpisów sejfu obecnym kluczem sesji. Zmiana hasła została przerwana.'
                        );
                    }
                    $enc = VaultCrypto::encrypt($decrypted, $newVaultKey);
                    $reEncryptedRows[] = [
                        'key_hash' => (string) $entry['key_hash'],
                        'encrypted_data' => $enc['encrypted'],
                        'iv' => $enc['iv'],
                        'tag' => $enc['tag'],
                    ];
                }

                $updVault = $pdo->prepare(
                    'UPDATE admin_vault SET encrypted_data = ?, iv = ?, tag = ?, updated_at = ? WHERE key_hash = ?'
                );
                foreach ($reEncryptedRows as $row) {
                    $updVault->execute([
                        $row['encrypted_data'],
                        $row['iv'],
                        $row['tag'],
                        $now,
                        $row['key_hash'],
                    ]);
                }
            }

            $updSetting = $pdo->prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)');
            $updSetting->execute(['ADMIN_PASSWORD_HASH', $newHash, $now]);
            $updSetting->execute(['ADMIN_AUTH_EPOCH', $newEpoch, $now]);
        });

        $session->setVaultKeyHex(bin2hex($newVaultKey));
        $session->setAdminAuthEpoch($newEpoch);
    }

    /**
     * @param array<string, string>|null $settings
     * @return array<string, ?string>
     */
    public function normalizeContactLinks(?array $settings = null): array
    {
        $all = $settings ?? $this->getAll();

        return [
            'telegram' => self::normalizeLink('telegram', $all['CONTACT_TELEGRAM'] ?? ''),
            'whatsapp' => self::normalizeLink('whatsapp', $all['CONTACT_WHATSAPP'] ?? ''),
            'instagram' => self::normalizeLink('instagram', $all['CONTACT_INSTAGRAM'] ?? ''),
            'facebook' => self::normalizeLink('facebook', $all['CONTACT_FACEBOOK'] ?? ''),
            'signal' => self::normalizeLink('signal', $all['CONTACT_SIGNAL'] ?? ''),
        ];
    }

    public static function normalizeLink(string $channel, string $raw): ?string
    {
        $val = trim($raw);
        if ($val === '' || $val === '#') {
            return null;
        }

        if (preg_match('/\A[a-zA-Z][a-zA-Z0-9+.-]*:/', $val) === 1) {
            if (!preg_match('/\Ahttps?:\/\//i', $val)) {
                return null;
            }
            $validated = filter_var($val, FILTER_VALIDATE_URL);
            return is_string($validated) ? $validated : null;
        }

        return match ($channel) {
            'telegram' => self::normalizeTelegram($val),
            'whatsapp' => self::normalizePhoneUrl('https://wa.me/', $val),
            'instagram' => self::normalizeHandleUrl('https://instagram.com/', $val, '/\A[a-zA-Z0-9._]{1,64}\z/'),
            'facebook' => self::normalizeHandleUrl('https://facebook.com/', $val, '/\A[a-zA-Z0-9.]{3,100}\z/'),
            'signal' => self::normalizeSignal($val),
            default => null,
        };
    }

    private static function normalizeTelegram(string $val): ?string
    {
        if (preg_match('/\A\+[0-9\s\-()]{6,20}\z/', $val) === 1) {
            $digits = preg_replace('/[^0-9]/', '', $val);
            return $digits !== '' ? 'https://t.me/+' . $digits : null;
        }
        return self::normalizeHandleUrl('https://t.me/', $val, '/\A[a-zA-Z0-9_]{3,64}\z/');
    }

    private static function normalizeSignal(string $val): ?string
    {
        if (str_starts_with($val, 'signal.me/')) {
            return 'https://' . $val;
        }
        $clean = ltrim($val, '@');
        if (preg_match('/\A[a-zA-Z0-9._]{3,64}\z/', $clean) === 1) {
            return 'https://signal.me/#u/' . $clean;
        }
        $digits = preg_replace('/[^0-9]/', '', $val);
        if ($digits !== null && strlen($digits) >= 6 && preg_match('/\A\+?[0-9\s\-()]+\z/', $val) === 1) {
            return 'https://signal.me/#p/+' . $digits;
        }
        return null;
    }

    private static function normalizePhoneUrl(string $prefix, string $val): ?string
    {
        if (preg_match('/\A\+?[0-9\s\-()]{6,20}\z/', $val) !== 1) {
            return null;
        }
        $digits = preg_replace('/[^0-9]/', '', $val);
        return ($digits !== null && strlen($digits) >= 6) ? $prefix . $digits : null;
    }

    private static function normalizeHandleUrl(string $prefix, string $val, string $regex): ?string
    {
        $handle = ltrim($val, '@');
        return preg_match($regex, $handle) === 1 ? $prefix . $handle : null;
    }

    private function toCamelKey(string $key): string
    {
        return match ($key) {
            'GALLERY_TITLE' => 'galleryTitle',
            'CONTACT_TELEGRAM' => 'contactTelegram',
            'CONTACT_WHATSAPP' => 'contactWhatsapp',
            'CONTACT_INSTAGRAM' => 'contactInstagram',
            'CONTACT_FACEBOOK' => 'contactFacebook',
            'CONTACT_SIGNAL' => 'contactSignal',
            'TELEGRAM_BOT_TOKEN' => 'telegramBotToken',
            'TELEGRAM_CHAT_ID' => 'telegramChatId',
            'LITESPEED_INTERNAL_PREFIX' => 'litespeedInternalPrefix',
            'AI_WORKER_PUBLIC_KEY' => 'aiWorkerPublicKey',
            'AI_WEBHOOK_URL' => 'aiWebhookUrl',
            'AI_WEBHOOK_SECRET' => 'aiWebhookSecret',
            'AI_DEFAULT_QUALITY_THRESHOLD' => 'aiDefaultQualityThreshold',
            default => strtolower($key),
        };
    }
}
