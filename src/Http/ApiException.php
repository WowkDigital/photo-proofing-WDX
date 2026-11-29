<?php

declare(strict_types=1);

namespace PhotoProofing\Http;

final class ApiException extends \RuntimeException
{
    public function __construct(
        public readonly int $statusCode,
        public readonly string $errorCode,
        string $message,
        public readonly mixed $details = null,
        public readonly array $headers = []
    ) {
        parent::__construct($message, $statusCode);
    }
}
