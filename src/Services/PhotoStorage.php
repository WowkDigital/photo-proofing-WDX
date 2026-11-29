<?php

declare(strict_types=1);

namespace PhotoProofing\Services;

use PhotoProofing\Config;

final class PhotoStorage
{
    public function __construct(private readonly Config $config)
    {
    }

    public function generateStorageName(): string
    {
        return bin2hex(random_bytes(8)) . '.enc';
    }

    public static function isValidStorageName(string $name): bool
    {
        return preg_match('/\A[a-f0-9]{16}\.enc\z/', $name) === 1;
    }

    public static function isValidSlug(string $slug): bool
    {
        return preg_match('/\A[a-zA-Z0-9_-]{1,128}\z/', $slug) === 1;
    }

    public static function isValidBundleHash(string $hash): bool
    {
        return preg_match('/\A[a-f0-9]{16}\z/', $hash) === 1;
    }

    public function albumDir(string $slug): ?string
    {
        if (!self::isValidSlug($slug)) {
            return null;
        }
        return $this->config->photosRootDir() . DIRECTORY_SEPARATOR . $slug;
    }

    public function albumSubDir(string $slug, string $sub): ?string
    {
        if (!in_array($sub, ['full', 'thumbs', 'bundles'], true)) {
            return null;
        }
        $albumDir = $this->albumDir($slug);
        if ($albumDir === null) {
            return null;
        }
        return $albumDir . DIRECTORY_SEPARATOR . $sub;
    }

    public function ensureAlbumDirs(string $slug): void
    {
        $this->config->ensureStorageDirs();
        $albumDir = $this->albumDir($slug);
        if ($albumDir === null) {
            throw new \InvalidArgumentException('Nieprawidłowy slug albumu.');
        }

        foreach (['full', 'thumbs', 'bundles'] as $sub) {
            $dir = $albumDir . DIRECTORY_SEPARATOR . $sub;
            if (!is_dir($dir) && !mkdir($dir, 0755, true) && !is_dir($dir)) {
                throw new \RuntimeException('Nie można utworzyć katalogu sesji: ' . $dir);
            }
        }
    }

    public function getFilePath(string $slug, string $storageName, string $variant): ?string
    {
        if (!self::isValidSlug($slug) || !self::isValidStorageName($storageName)) {
            return null;
        }

        $sub = match ($variant) {
            'full' => 'full',
            'thumb' => 'thumbs',
            default => null,
        };
        if ($sub === null) {
            return null;
        }

        $dir = $this->albumSubDir($slug, $sub);
        return $dir !== null ? $dir . DIRECTORY_SEPARATOR . $storageName : null;
    }

    public function getBundlePath(string $slug, string $bundleHash): ?string
    {
        if (!self::isValidSlug($slug) || !self::isValidBundleHash($bundleHash)) {
            return null;
        }
        $dir = $this->albumSubDir($slug, 'bundles');
        return $dir !== null ? $dir . DIRECTORY_SEPARATOR . 'bundle_' . $bundleHash . '.bin' : null;
    }

    public function getRelativeInternalPath(string $slug, string $sub, string $filename): ?string
    {
        if (!self::isValidSlug($slug) || !in_array($sub, ['full', 'thumbs', 'bundles'], true)) {
            return null;
        }

        $validFile = match ($sub) {
            'full', 'thumbs' => self::isValidStorageName($filename),
            'bundles' => preg_match('/\Abundle_[a-f0-9]{16}\.bin\z/', $filename) === 1,
        };

        if (!$validFile) {
            return null;
        }

        return $slug . '/' . $sub . '/' . $filename;
    }

    /**
     * @return array{fullSize: int, thumbSize: int}
     */
    public function storeUploadedFiles(string $slug, string $mainTmp, string $thumbTmp, string $storageName): array
    {
        $this->ensureAlbumDirs($slug);

        $fullDest = $this->getFilePath($slug, $storageName, 'full');
        $thumbDest = $this->getFilePath($slug, $storageName, 'thumb');

        if ($fullDest === null || $thumbDest === null) {
            throw new \InvalidArgumentException('Nieprawidłowa nazwa pliku docelowego.');
        }

        $movedFull = is_uploaded_file($mainTmp) ? move_uploaded_file($mainTmp, $fullDest) : rename($mainTmp, $fullDest);
        if (!$movedFull) {
            throw new \RuntimeException('Nie udało się zapisać zaszyfrowanego pliku głównego.');
        }

        $movedThumb = is_uploaded_file($thumbTmp) ? move_uploaded_file($thumbTmp, $thumbDest) : rename($thumbTmp, $thumbDest);
        if (!$movedThumb) {
            @unlink($fullDest);
            throw new \RuntimeException('Nie udało się zapisać zaszyfrowanej miniatury.');
        }

        return [
            'fullSize' => (int) (filesize($fullDest) ?: 0),
            'thumbSize' => (int) (filesize($thumbDest) ?: 0),
        ];
    }

    public function deleteFiles(string $slug, string $storageName): void
    {
        $full = $this->getFilePath($slug, $storageName, 'full');
        $thumb = $this->getFilePath($slug, $storageName, 'thumb');
        if ($full !== null && is_file($full)) {
            @unlink($full);
        }
        if ($thumb !== null && is_file($thumb)) {
            @unlink($thumb);
        }
    }

    public function deleteAlbumDirectory(string $slug): void
    {
        $albumDir = $this->albumDir($slug);
        if ($albumDir === null || !is_dir($albumDir)) {
            return;
        }

        foreach (['full', 'thumbs', 'bundles'] as $sub) {
            $subDir = $albumDir . DIRECTORY_SEPARATOR . $sub;
            if (!is_dir($subDir)) {
                continue;
            }
            $entries = @scandir($subDir);
            if (is_array($entries)) {
                foreach ($entries as $entry) {
                    if ($entry === '.' || $entry === '..') {
                        continue;
                    }
                    $target = $subDir . DIRECTORY_SEPARATOR . $entry;
                    if (is_file($target) || is_link($target)) {
                        @unlink($target);
                    }
                }
            }
            @rmdir($subDir);
        }

        @rmdir($albumDir);
    }
}
