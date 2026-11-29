<?php

declare(strict_types=1);

namespace PhotoProofing\Http;

final class Response
{
    public function __construct(
        public readonly int $status,
        public readonly array $headers,
        public readonly mixed $body,
        public readonly ?string $filePath = null
    ) {
    }

    public static function json(mixed $data, int $status = 200, array $headers = []): self
    {
        $headers = array_merge([
            'Content-Type' => 'application/json; charset=utf-8',
            'Cache-Control' => 'no-store',
            'X-Content-Type-Options' => 'nosniff',
        ], $headers);

        $encoded = json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        return new self($status, $headers, $encoded);
    }

    public static function error(string $code, string $message, int $status, mixed $details = null, array $headers = []): self
    {
        return self::json([
            'error' => [
                'code' => $code,
                'message' => $message,
                'details' => $details,
            ],
        ], $status, $headers);
    }

    public static function noContent(): self
    {
        return new self(204, ['X-Content-Type-Options' => 'nosniff'], '');
    }

    public static function file(
        string $path,
        string $contentType,
        ?string $downloadName = null,
        bool $privateCache = true,
        ?string $ifNoneMatch = null,
        ?callable $afterSend = null,
        bool $immutable = false,
        ?string $litespeedLocation = null
    ): self {
        if (!is_file($path) || !is_readable($path)) {
            return self::error('NOT_FOUND', 'Plik nie istnieje.', 404);
        }

        $mtime = filemtime($path) ?: 0;
        $size = filesize($path) ?: 0;
        $etag = '"' . hash('sha256', $path . '|' . $mtime . '|' . $size) . '"';

        $headers = [
            'Content-Type' => $contentType,
            'ETag' => $etag,
            'X-Content-Type-Options' => 'nosniff',
            'X-Robots-Tag' => 'noindex, nofollow',
        ];

        if ($privateCache && $immutable) {
            $headers['Cache-Control'] = 'private, max-age=31536000, immutable';
        } elseif ($privateCache) {
            $headers['Cache-Control'] = 'private, max-age=86400, stale-while-revalidate=604800';
        } else {
            $headers['Cache-Control'] = 'no-store, must-revalidate';
        }

        if ($downloadName !== null) {
            $safeName = preg_replace('/[^a-zA-Z0-9._-]/', '_', $downloadName) ?: 'download';
            $headers['Content-Disposition'] = 'attachment; filename="' . $safeName . '"';
        }

        if ($ifNoneMatch !== null && trim($ifNoneMatch) === $etag) {
            return new self(304, $headers, '');
        }

        if ($litespeedLocation !== null && $litespeedLocation !== '') {
            $headers['X-LiteSpeed-Location'] = $litespeedLocation;
            return new self(200, $headers, '', null);
        }

        $headers['Content-Length'] = (string) $size;
        return new self(200, $headers, $afterSend, $path);
    }

    public function send(): void
    {
        http_response_code($this->status);
        foreach ($this->headers as $name => $value) {
            header($name . ': ' . $value);
        }

        if ($this->filePath !== null) {
            if (ob_get_level() > 0) {
                @ob_end_clean();
            }
            readfile($this->filePath);
            if (is_callable($this->body)) {
                ($this->body)();
            }
            return;
        }

        if ($this->status !== 204 && $this->status !== 304 && is_string($this->body)) {
            echo $this->body;
        }
    }
}
