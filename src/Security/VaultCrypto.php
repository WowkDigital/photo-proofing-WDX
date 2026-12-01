<?php

declare(strict_types=1);

namespace PhotoProofing\Security;

final class VaultCrypto
{
    public const int PBKDF2_ITERATIONS = 100000;
    private const string CIPHER = 'aes-256-gcm';

    public static function deriveKey(string $password, string $salt): string
    {
        return hash_pbkdf2('sha256', $password, $salt, self::PBKDF2_ITERATIONS, 32, true);
    }

    public static function deriveBridgeKey(string $vaultSalt, string $adminPasswordHash): string
    {
        return hash('sha256', $vaultSalt . ':api-vault-bridge:' . $adminPasswordHash, true);
    }

    /**
     * @return array{encrypted: string, iv: string, tag: string}
     */
    public static function encrypt(string $plaintext, string $rawKey): array
    {
        if (strlen($rawKey) !== 32) {
            throw new \InvalidArgumentException('Klucz szyfrujący musi mieć 32 bajty.');
        }

        $ivLen = openssl_cipher_iv_length(self::CIPHER);
        if (!is_int($ivLen) || $ivLen <= 0) {
            throw new \RuntimeException('Nieprawidłowa długość IV dla AES-256-GCM.');
        }

        $iv = random_bytes($ivLen);
        $tag = '';
        $ciphertext = openssl_encrypt($plaintext, self::CIPHER, $rawKey, OPENSSL_RAW_DATA, $iv, $tag, '', 16);
        if ($ciphertext === false || strlen($tag) !== 16) {
            throw new \RuntimeException('Szyfrowanie AES-256-GCM nie powiodło się.');
        }

        return [
            'encrypted' => bin2hex($ciphertext),
            'iv' => bin2hex($iv),
            'tag' => bin2hex($tag),
        ];
    }

    public static function decrypt(string $encryptedHex, string $ivHex, string $tagHex, string $rawKey): ?string
    {
        if (strlen($rawKey) !== 32) {
            return null;
        }
        if (
            !self::isEvenHex($encryptedHex)
            || !self::isEvenHex($ivHex)
            || !self::isEvenHex($tagHex)
        ) {
            return null;
        }

        $ciphertext = hex2bin($encryptedHex);
        $iv = hex2bin($ivHex);
        $tag = hex2bin($tagHex);

        if ($ciphertext === false || $iv === false || $tag === false) {
            return null;
        }

        $plaintext = openssl_decrypt($ciphertext, self::CIPHER, $rawKey, OPENSSL_RAW_DATA, $iv, $tag);
        return $plaintext === false ? null : $plaintext;
    }

    /**
     * Akceptuje surowy klucz Base64, Base64URL, 64-znakowy Hex lub pełny URL z #klucz.
     * Zwraca kanoniczny standardowy Base64 (32 bajty) oraz jego hash SHA-256.
     *
     * @return array{base64: string, hash: string}
     */
    public static function canonicalizeKey(string $input): array
    {
        $candidate = trim($input);
        if (str_contains($candidate, '#')) {
            $parts = explode('#', $candidate);
            $candidate = trim((string) end($parts));
        }

        if ($candidate === '') {
            throw new \InvalidArgumentException('Klucz szyfrujący nie może być pusty.');
        }

        $raw = null;
        if (strlen($candidate) === 64 && ctype_xdigit($candidate)) {
            $decoded = hex2bin($candidate);
            if ($decoded !== false) {
                $raw = $decoded;
            }
        } else {
            $b64 = strtr($candidate, '-_', '+/');
            $remainder = strlen($b64) % 4;
            if ($remainder !== 0) {
                $b64 .= str_repeat('=', 4 - $remainder);
            }
            $decoded = base64_decode($b64, true);
            if ($decoded !== false) {
                $raw = $decoded;
            }
        }

        if ($raw === null || strlen($raw) !== 32) {
            throw new \InvalidArgumentException('Klucz szyfrujący musi mieć dokładnie 256 bitów (32 bajty) w formacie Base64 lub Hex.');
        }

        $canonicalBase64 = base64_encode($raw);
        return [
            'base64' => $canonicalBase64,
            'hash' => hash('sha256', $canonicalBase64),
        ];
    }

    private static function isEvenHex(string $value): bool
    {
        return $value !== '' && (strlen($value) % 2 === 0) && ctype_xdigit($value);
    }
}
