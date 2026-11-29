<?php

declare(strict_types=1);

namespace PhotoProofing\Services;

final class TelegramService
{
    /** @var callable(string, array<string, string>): array{httpCode: int, body: string, error: ?string} */
    private $transport;

    public function __construct(
        private readonly SettingsService $settings,
        private readonly AuditLogger $logger,
        ?callable $transport = null
    ) {
        $this->transport = $transport ?? [self::class, 'defaultCurlTransport'];
    }

    public static function escapeHtml(string $value): string
    {
        return str_replace(['&', '<', '>'], ['&amp;', '&lt;', '&gt;'], $value);
    }

    /**
     * @param array<string, string> $clientData
     * @param list<array{originalName: string, storageName?: string, note?: string}> $items
     * @return list<string>
     */
    public static function formatSelectionMessages(
        string $albumName,
        array $clientData,
        array $items,
        int $maxChunkChars = 3800
    ): array {
        $lines = [
            '📸 <b>Nowy wybór zdjęć!</b>',
            '----------------------------',
            '📂 <b>Album:</b> ' . self::escapeHtml($albumName),
            '👤 <b>Klient:</b> ' . self::escapeHtml($clientData['name'] ?? 'Brak'),
        ];

        if (($clientData['email'] ?? '') !== '') {
            $lines[] = '📧 <b>Email:</b> ' . self::escapeHtml($clientData['email']);
        }
        if (($clientData['phone'] ?? '') !== '') {
            $lines[] = '📞 <b>Tel:</b> ' . self::escapeHtml($clientData['phone']);
        }

        $socials = [];
        if (($clientData['telegram'] ?? '') !== '') {
            $socials[] = 'TG: ' . self::formatSocial($clientData['telegram']);
        }
        if (($clientData['instagram'] ?? '') !== '') {
            $socials[] = 'IG: ' . self::formatSocial($clientData['instagram']);
        }
        if (($clientData['facebook'] ?? '') !== '') {
            $socials[] = 'FB: ' . self::escapeHtml($clientData['facebook']);
        }
        if ($socials !== []) {
            $lines[] = '🔗 <b>Kontakt:</b> ' . implode(' | ', $socials);
        }

        if (($clientData['notes'] ?? '') !== '') {
            $noteHeader = '📝 <b>Notatki:</b> ';
            $escapedNotes = self::escapeHtml($clientData['notes']);
            $maxLineLen = max(200, $maxChunkChars - 1200);
            if (mb_strlen($noteHeader . $escapedNotes, 'UTF-8') <= $maxLineLen) {
                $lines[] = $noteHeader . $escapedNotes;
            } else {
                $lines[] = $noteHeader . mb_substr($escapedNotes, 0, $maxLineLen - mb_strlen($noteHeader, 'UTF-8') - 3, 'UTF-8') . '...';
            }
        }

        $lines[] = '🖼️ <b>Liczba zdjęć:</b> ' . count($items);
        $lines[] = '';
        $lines[] = '<b>Lista plików:</b>';

        $header = implode("\n", $lines) . "\n";
        $messages = [];
        $current = $header;

        foreach ($items as $item) {
            $name = (string) ($item['originalName'] !== '' ? $item['originalName'] : ($item['storageName'] ?? ''));
            $entry = '<code>' . self::escapeHtml($name) . '</code>';
            $note = trim((string) ($item['note'] ?? ''));
            if ($note !== '') {
                $entry .= ' — <i>' . self::escapeHtml($note) . '</i>';
            }
            $entry .= "\n";

            if (mb_strlen($current . $entry, 'UTF-8') > $maxChunkChars) {
                if (trim($current) !== '') {
                    $messages[] = rtrim($current);
                }
                $partNum = count($messages) + 1;
                $contPrefix = "📂 <b>" . self::escapeHtml($albumName) . " — cd. ({$partNum})</b>\n";
                $current = $contPrefix . $entry;
                if (mb_strlen($current, 'UTF-8') > $maxChunkChars) {
                    $current = mb_substr($current, 0, $maxChunkChars - 4, 'UTF-8') . "...\n";
                }
            } else {
                $current .= $entry;
            }
        }

        if (trim($current) !== '') {
            $messages[] = rtrim($current);
        }

        return $messages;
    }

    public function isEnabled(): bool
    {
        return $this->settings->get('TELEGRAM_BOT_ENABLED', '0') === '1';
    }

    /**
     * @param array<string, string> $clientData
     * @param list<array{originalName: string, storageName?: string, note?: string}> $items
     */
    public function sendSelectionNotification(string $albumName, array $clientData, array $items): bool
    {
        $all = $this->settings->getAll();
        if (($all['TELEGRAM_BOT_ENABLED'] ?? '0') !== '1') {
            return false;
        }

        $token = trim($all['TELEGRAM_BOT_TOKEN'] ?? '');
        $chatId = trim($all['TELEGRAM_CHAT_ID'] ?? '');
        if ($token === '' || $chatId === '') {
            $this->logger->log('warning', 'Telegram włączony, ale brak tokenu lub chat_id.', 'telegram');
            return false;
        }

        $url = 'https://api.telegram.org/bot' . $token . '/sendMessage';
        $chunks = self::formatSelectionMessages($albumName, $clientData, $items);

        foreach ($chunks as $idx => $text) {
            $res = ($this->transport)($url, [
                'chat_id' => $chatId,
                'text' => $text,
                'parse_mode' => 'HTML',
            ]);

            if ($res['httpCode'] !== 200) {
                $this->logger->log('error', 'Błąd wysyłki powiadomienia Telegram', 'telegram', [
                    'chunk' => $idx + 1,
                    'httpCode' => $res['httpCode'],
                    'curlError' => $res['error'],
                    'response' => $res['body'],
                ]);
                return false;
            }
        }

        return true;
    }

    /**
     * @param array<string, string> $payload
     * @return array{httpCode: int, body: string, error: ?string}
     */
    public static function defaultCurlTransport(string $url, array $payload): array
    {
        $ch = curl_init($url);
        if ($ch === false) {
            return ['httpCode' => 0, 'body' => '', 'error' => 'curl_init failed'];
        }

        curl_setopt($ch, CURLOPT_POST, true);
        curl_setopt($ch, CURLOPT_POSTFIELDS, http_build_query($payload));
        curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
        curl_setopt($ch, CURLOPT_TIMEOUT, 10);

        $body = curl_exec($ch);
        $httpCode = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $err = $body === false ? curl_error($ch) : null;

        return [
            'httpCode' => $httpCode,
            'body' => is_string($body) ? $body : '',
            'error' => $err,
        ];
    }

    private static function formatSocial(string $raw): string
    {
        $val = trim($raw);
        if (preg_match('/\Ahttps?:\/\//i', $val) === 1) {
            return self::escapeHtml($val);
        }
        return '@' . self::escapeHtml(ltrim($val, '@'));
    }
}
