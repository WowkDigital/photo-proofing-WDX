<?php

declare(strict_types=1);

namespace PhotoProofing\Services;

final class WebhookService
{
    public function __construct(
        private readonly SettingsService $settings,
        private readonly AuditLogger $logger
    ) {
    }

    /**
     * @return array{sent: bool, statusCode: ?int, error: ?string}
     */
    public function notifyAlbumPhotosReady(int $albumId, string $albumSlug, int $pendingCount): array
    {
        $url = trim($this->settings->get('AI_WEBHOOK_URL', ''));
        if ($url === '') {
            return ['sent' => false, 'statusCode' => null, 'error' => null];
        }

        if (!function_exists('curl_init')) {
            $err = 'Rozszerzenie cURL nie jest dostępne na serwerze.';
            $this->logger->log('warning', 'Nie udało się wysłać webhooka AI', 'system', ['albumId' => $albumId, 'error' => $err]);
            return ['sent' => false, 'statusCode' => null, 'error' => $err];
        }

        $payload = json_encode([
            'event' => 'album.photos_ready',
            'albumId' => $albumId,
            'albumSlug' => $albumSlug,
            'pendingCount' => $pendingCount,
            'timestamp' => gmdate('Y-m-d\TH:i:s\Z'),
        ], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);

        $headers = [
            'Content-Type: application/json',
            'User-Agent: PhotoProofing-v2-Webhook/1.0',
        ];

        $secret = trim($this->settings->get('AI_WEBHOOK_SECRET', ''));
        if ($secret !== '') {
            $sig = hash_hmac('sha256', $payload, $secret);
            $headers[] = 'X-PhotoProofing-Signature: sha256=' . $sig;
        }

        $ch = curl_init($url);
        if ($ch === false) {
            $err = 'Nie można zainicjalizować żądania cURL.';
            $this->logger->log('warning', 'Nie udało się wysłać webhooka AI', 'system', ['albumId' => $albumId, 'error' => $err]);
            return ['sent' => false, 'statusCode' => null, 'error' => $err];
        }

        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $payload,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 2,
            CURLOPT_TIMEOUT => 3,
        ]);

        curl_exec($ch);
        $curlErr = curl_error($ch);
        $statusCode = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        unset($ch);

        if ($curlErr !== '') {
            $this->logger->log('warning', 'Błąd wysyłki webhooka AI', 'system', [
                'albumId' => $albumId,
                'url' => $url,
                'error' => $curlErr,
            ]);
            return ['sent' => false, 'statusCode' => $statusCode > 0 ? $statusCode : null, 'error' => $curlErr];
        }

        $ok = $statusCode >= 200 && $statusCode < 300;
        if (!$ok) {
            $this->logger->log('warning', 'Webhook AI zwrócił błąd HTTP', 'system', [
                'albumId' => $albumId,
                'statusCode' => $statusCode,
            ]);
        }

        return [
            'sent' => $ok,
            'statusCode' => $statusCode,
            'error' => $ok ? null : ('HTTP ' . $statusCode),
        ];
    }
}
