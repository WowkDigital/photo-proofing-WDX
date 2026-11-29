<?php

declare(strict_types=1);

namespace PhotoProofing\Http;

final class Request
{
    public readonly string $method;
    public readonly string $path;
    public readonly array $query;
    /** @var array<string, string> */
    private array $headers;
    private ?array $parsedJson = null;
    private bool $jsonParsed = false;

    public function __construct(
        ?string $method = null,
        ?string $uri = null,
        ?array $query = null,
        ?array $headers = null
    ) {
        $this->method = strtoupper($method ?? ($_SERVER['REQUEST_METHOD'] ?? 'GET'));
        $rawUri = $uri ?? ($_SERVER['REQUEST_URI'] ?? '/');
        $parsedPath = parse_url($rawUri, PHP_URL_PATH);
        $path = is_string($parsedPath) ? $parsedPath : '/';
        if ($path !== '/' && str_ends_with($path, '/')) {
            $path = rtrim($path, '/');
        }
        $this->path = $path === '' ? '/' : $path;
        $this->query = $query ?? $_GET;
        $this->headers = $headers ?? $this->extractHeaders();
    }

    public function header(string $name): ?string
    {
        $key = strtolower($name);
        return $this->headers[$key] ?? null;
    }

    public function bearerToken(): ?string
    {
        $auth = $this->header('authorization');
        if ($auth === null) {
            return null;
        }
        if (preg_match('/\ABearer\s+(\S+)\z/i', trim($auth), $m) === 1) {
            return $m[1];
        }
        return null;
    }

    public function queryParam(string $key, ?string $default = null): ?string
    {
        $val = $this->query[$key] ?? $default;
        return is_string($val) ? $val : $default;
    }

    public function ip(): string
    {
        $ip = $_SERVER['REMOTE_ADDR'] ?? 'unknown';
        return is_string($ip) && $ip !== '' ? $ip : 'unknown';
    }

    public function isStateChanging(): bool
    {
        return in_array($this->method, ['POST', 'PUT', 'PATCH', 'DELETE'], true);
    }

    public function isPayloadTooLarge(): bool
    {
        if (!in_array($this->method, ['POST', 'PUT', 'PATCH'], true)) {
            return false;
        }
        $contentLength = isset($_SERVER['CONTENT_LENGTH']) ? (int) $_SERVER['CONTENT_LENGTH'] : 0;
        if ($contentLength <= 0) {
            return false;
        }
        $postMax = self::iniSizeToBytes((string) ini_get('post_max_size'));
        return $postMax > 0 && $contentLength > $postMax && empty($_POST) && empty($_FILES);
    }

    public function json(): array
    {
        if ($this->jsonParsed) {
            return $this->parsedJson ?? [];
        }

        $raw = file_get_contents('php://input');
        if ($raw === false || trim($raw) === '') {
            $this->jsonParsed = true;
            $this->parsedJson = [];
            return [];
        }

        try {
            $decoded = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new ApiException(400, 'INVALID_JSON', 'Nieprawidłowy format JSON w treści żądania.');
        }

        if (!is_array($decoded)) {
            throw new ApiException(400, 'INVALID_JSON', 'Treść JSON musi być obiektem lub tablicą.');
        }

        $this->jsonParsed = true;
        $this->parsedJson = $decoded;
        return $decoded;
    }

    public function postField(string $key, ?string $default = null): ?string
    {
        $val = $_POST[$key] ?? $default;
        return is_string($val) ? $val : $default;
    }

    public function uploadedFile(string $key): ?array
    {
        $file = $_FILES[$key] ?? null;
        return is_array($file) ? $file : null;
    }

    public static function scalarString(array $data, string $key, string $default = ''): string
    {
        if (!array_key_exists($key, $data) || $data[$key] === null) {
            return $default;
        }
        $val = $data[$key];
        if (is_array($val) || is_object($val)) {
            throw new ApiException(400, 'INVALID_INPUT', 'Pole "' . $key . '" musi być wartością tekstową.');
        }
        return (string) $val;
    }

    /**
     * @return array<string, string>
     */
    private function extractHeaders(): array
    {
        $headers = [];
        foreach ($_SERVER as $key => $value) {
            if (!is_string($value)) {
                continue;
            }
            if (str_starts_with($key, 'HTTP_')) {
                $name = strtolower(str_replace('_', '-', substr($key, 5)));
                $headers[$name] = $value;
            } elseif (in_array($key, ['CONTENT_TYPE', 'CONTENT_LENGTH'], true)) {
                $name = strtolower(str_replace('_', '-', $key));
                $headers[$name] = $value;
            }
        }
        if (!isset($headers['authorization'])) {
            $redirectAuth = $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? null;
            if (is_string($redirectAuth) && $redirectAuth !== '') {
                $headers['authorization'] = $redirectAuth;
            }
        }
        return $headers;
    }

    public static function iniSizeToBytes(string $val): int
    {
        $val = trim($val);
        if ($val === '' || $val === '0') {
            return 0;
        }
        $unit = strtolower($val[strlen($val) - 1]);
        $num = (int) $val;
        return match ($unit) {
            'g' => $num * 1024 * 1024 * 1024,
            'm' => $num * 1024 * 1024,
            'k' => $num * 1024,
            default => $num,
        };
    }
}
