<?php

declare(strict_types=1);

namespace PhotoProofing\Services;

use PhotoProofing\Database;

final class ThumbBundleService
{
    public const int BUNDLE_SIZE = 50;

    public function __construct(
        private readonly Database $db,
        private readonly PhotoStorage $storage
    ) {
    }

    /**
     * @return array<int, array{hash: string, photoIds: array<int, int>, count: int}>
     */
    public function syncBundlesForAlbum(int $albumId, string $slug): array
    {
        if (!PhotoStorage::isValidSlug($slug)) {
            return [];
        }

        $stmt = $this->db->pdo()->prepare(
            'SELECT id, storage_name FROM photos WHERE album_id = ? ORDER BY sort_order ASC, id ASC'
        );
        $stmt->execute([$albumId]);
        $rows = $stmt->fetchAll();

        if ($rows === []) {
            $this->pruneStaleBundles($slug, []);
            return [];
        }

        $chunks = array_chunk($rows, self::BUNDLE_SIZE);
        $activeHashes = [];
        $manifest = [];

        foreach ($chunks as $chunk) {
            $sig = implode(',', array_map(
                static fn (array $r): string => ((int) $r['id']) . ':' . ((string) $r['storage_name']),
                $chunk
            ));
            $hash = substr(hash('sha256', $sig), 0, 16);
            $activeHashes[$hash] = true;

            $bundlePath = $this->storage->getBundlePath($slug, $hash);
            if ($bundlePath === null) {
                continue;
            }

            if (!is_file($bundlePath)) {
                $this->buildBundleFile($slug, $bundlePath, $chunk);
            }

            $manifest[] = [
                'hash' => $hash,
                'photoIds' => array_map(static fn (array $r): int => (int) $r['id'], $chunk),
                'count' => count($chunk),
            ];
        }

        $this->pruneStaleBundles($slug, $activeHashes);

        return $manifest;
    }

    /**
     * @param array<int, array<string, mixed>> $chunk
     */
    private function buildBundleFile(string $slug, string $bundlePath, array $chunk): void
    {
        $this->storage->ensureAlbumDirs($slug);

        $items = [];
        $payloadChunks = [];
        $offset = 0;

        foreach ($chunk as $row) {
            $photoId = (int) $row['id'];
            $storageName = (string) $row['storage_name'];
            $thumbPath = $this->storage->getFilePath($slug, $storageName, 'thumb');
            if ($thumbPath === null || !is_file($thumbPath)) {
                continue;
            }

            $bytes = file_get_contents($thumbPath);
            if (!is_string($bytes)) {
                continue;
            }

            $len = strlen($bytes);
            $items[] = [
                'id' => $photoId,
                'offset' => $offset,
                'length' => $len,
            ];
            $payloadChunks[] = $bytes;
            $offset += $len;
        }

        $headerJson = json_encode(['v' => 1, 'items' => $items], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        $binary = 'PPB1' . pack('N', strlen($headerJson)) . $headerJson . implode('', $payloadChunks);

        $tmpPath = $bundlePath . '.tmp.' . bin2hex(random_bytes(4));
        if (file_put_contents($tmpPath, $binary) === false) {
            @unlink($tmpPath);
            throw new \RuntimeException('Nie udało się zapisać paczki miniatur.');
        }

        if (!rename($tmpPath, $bundlePath)) {
            @unlink($tmpPath);
            throw new \RuntimeException('Nie udało się sfinalizować paczki miniatur.');
        }
    }

    /**
     * @param array<string, bool> $activeHashes
     */
    private function pruneStaleBundles(string $slug, array $activeHashes): void
    {
        $bundlesDir = $this->storage->albumSubDir($slug, 'bundles');
        if ($bundlesDir === null || !is_dir($bundlesDir)) {
            return;
        }

        $entries = @scandir($bundlesDir);
        if (!is_array($entries)) {
            return;
        }

        foreach ($entries as $entry) {
            if ($entry === '.' || $entry === '..') {
                continue;
            }
            if (preg_match('/\Abundle_([a-f0-9]{16})\.bin\z/', $entry, $m) === 1) {
                $hash = $m[1];
                if (!isset($activeHashes[$hash])) {
                    @unlink($bundlesDir . DIRECTORY_SEPARATOR . $entry);
                }
            }
        }
    }
}
