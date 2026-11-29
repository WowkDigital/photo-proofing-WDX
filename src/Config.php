<?php

declare(strict_types=1);

namespace PhotoProofing;

final class Config
{
    public readonly string $baseDir;
    public readonly string $storageDir;

    public function __construct(?string $baseDir = null, ?string $storageDir = null)
    {
        $this->baseDir = rtrim($baseDir ?? dirname(__DIR__), '/\\');
        $envStorage = getenv('PROOFING_STORAGE_DIR');
        $resolvedStorage = $storageDir ?? (is_string($envStorage) && $envStorage !== '' ? $envStorage : $this->baseDir . DIRECTORY_SEPARATOR . 'storage');
        $this->storageDir = rtrim($resolvedStorage, '/\\');
    }

    public function dataDir(): string
    {
        return $this->storageDir . DIRECTORY_SEPARATOR . 'data';
    }

    public function dbPath(): string
    {
        return $this->dataDir() . DIRECTORY_SEPARATOR . 'database.sqlite';
    }

    public function photosRootDir(): string
    {
        return $this->storageDir . DIRECTORY_SEPARATOR . 'photos';
    }

    public function logsDir(): string
    {
        return $this->storageDir . DIRECTORY_SEPARATOR . 'logs';
    }

    public function selectionsLogPath(): string
    {
        return $this->logsDir() . DIRECTORY_SEPARATOR . 'selections.jsonl';
    }

    public function litespeedInternalPrefix(): string
    {
        $raw = getenv('PROOFING_LITESPEED_INTERNAL_PREFIX');
        if (!is_string($raw)) {
            return '';
        }
        $trimmed = rtrim(trim($raw), '/');
        if ($trimmed === '' || str_contains($trimmed, '..')) {
            return '';
        }
        return preg_match('/\A\/[a-zA-Z0-9_\/-]{1,120}\z/', $trimmed) === 1 ? $trimmed : '';
    }

    public function shouldEmitLiteSpeedHeader(): bool
    {
        return PHP_SAPI !== 'cli-server' || getenv('PROOFING_LITESPEED_FORCE_HEADER') === '1';
    }

    public function ensureStorageDirs(): void
    {
        foreach ([
            $this->storageDir,
            $this->dataDir(),
            $this->photosRootDir(),
            $this->logsDir(),
        ] as $dir) {
            if (!is_dir($dir) && !mkdir($dir, 0755, true) && !is_dir($dir)) {
                throw new \RuntimeException('Nie można utworzyć katalogu storage: ' . $dir);
            }
        }
    }
}
