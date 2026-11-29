<?php

declare(strict_types=1);

namespace PhotoProofing\Security;

use PDO;
use PhotoProofing\Database;

final class RateLimiter
{
    public function __construct(private readonly Database $db)
    {
    }

    /**
     * @return array{allowed: bool, remaining: int, retryAfter: int}
     */
    public function hit(string $bucket, string $ip, int $maxAttempts, int $windowSeconds): array
    {
        $now = time();

        return $this->db->transaction(function (PDO $pdo) use ($bucket, $ip, $maxAttempts, $windowSeconds, $now): array {
            $stmt = $pdo->prepare('SELECT attempts, window_start FROM rate_limits WHERE bucket = ? AND ip = ?');
            $stmt->execute([$bucket, $ip]);
            $row = $stmt->fetch();

            if (!$row || ($now - (int) $row['window_start']) >= $windowSeconds) {
                $upsert = $pdo->prepare(
                    'INSERT OR REPLACE INTO rate_limits (bucket, ip, attempts, window_start) VALUES (?, ?, 1, ?)'
                );
                $upsert->execute([$bucket, $ip, $now]);
                return [
                    'allowed' => true,
                    'remaining' => max(0, $maxAttempts - 1),
                    'retryAfter' => 0,
                ];
            }

            $attempts = (int) $row['attempts'];
            $windowStart = (int) $row['window_start'];

            if ($attempts >= $maxAttempts) {
                $retryAfter = max(1, $windowSeconds - ($now - $windowStart));
                return [
                    'allowed' => false,
                    'remaining' => 0,
                    'retryAfter' => $retryAfter,
                ];
            }

            $newAttempts = $attempts + 1;
            $upd = $pdo->prepare('UPDATE rate_limits SET attempts = ? WHERE bucket = ? AND ip = ?');
            $upd->execute([$newAttempts, $bucket, $ip]);

            return [
                'allowed' => true,
                'remaining' => max(0, $maxAttempts - $newAttempts),
                'retryAfter' => 0,
            ];
        });
    }

    public function clear(string $bucket, string $ip): void
    {
        $stmt = $this->db->pdo()->prepare('DELETE FROM rate_limits WHERE bucket = ? AND ip = ?');
        $stmt->execute([$bucket, $ip]);
    }
}
