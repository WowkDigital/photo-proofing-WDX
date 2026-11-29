<?php

declare(strict_types=1);

namespace PhotoProofing\Services;

use PhotoProofing\Config;
use PhotoProofing\Database;

final class AuditLogger
{
    public function __construct(
        private readonly Database $db,
        private readonly Config $config
    ) {
    }

    public function log(
        string $level,
        string $event,
        string $actor = 'system',
        mixed $details = null,
        string $ip = ''
    ): void {
        try {
            $encodedDetails = null;
            if ($details !== null) {
                $encodedDetails = json_encode($details, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            }
            $stmt = $this->db->pdo()->prepare(
                'INSERT INTO audit_logs (level, event, actor, details, ip_address, created_at) VALUES (?, ?, ?, ?, ?, ?)'
            );
            $stmt->execute([
                $level,
                $event,
                $actor,
                $encodedDetails,
                $ip,
                $this->db->nowUtc(),
            ]);
        } catch (\Throwable $e) {
            error_log('AuditLogger error: ' . $e->getMessage());
        }
    }

    /**
     * @param array<string, mixed> $record
     */
    public function appendSelectionBackup(array $record): void
    {
        $this->config->ensureStorageDirs();
        $line = json_encode($record, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR) . "\n";
        $path = $this->config->selectionsLogPath();
        if (file_put_contents($path, $line, FILE_APPEND | LOCK_EX) === false) {
            error_log('Nie udało się zapisać kopii wyboru do ' . $path);
        }
    }
}
