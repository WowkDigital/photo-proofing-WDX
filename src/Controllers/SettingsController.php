<?php

declare(strict_types=1);

namespace PhotoProofing\Controllers;

use PhotoProofing\Config;
use PhotoProofing\Database;
use PhotoProofing\Http\ApiException;
use PhotoProofing\Http\Request;
use PhotoProofing\Http\Response;
use PhotoProofing\Security\AuthGuard;
use PhotoProofing\Security\Session;
use PhotoProofing\Services\AuditLogger;
use PhotoProofing\Services\SettingsService;

final class SettingsController
{
    public function __construct(
        private readonly Config $config,
        private readonly Database $db,
        private readonly AuthGuard $guard,
        private readonly Session $session,
        private readonly SettingsService $settings,
        private readonly AuditLogger $logger
    ) {
    }

    public function index(Request $request): Response
    {
        $this->guard->requireAdminOrToken($request, 'settings:read');
        return Response::json([
            'settings' => $this->settings->getPublicSettingsView(),
        ]);
    }

    public function update(Request $request): Response
    {
        $this->guard->requireAdminSessionOnly($request, true);
        $body = $request->json();

        $galleryTitle = trim(Request::scalarString($body, 'galleryTitle', $this->settings->get('GALLERY_TITLE', 'Galeria Zdjęć')));
        if ($galleryTitle === '' || mb_strlen($galleryTitle, 'UTF-8') > 150) {
            throw new ApiException(400, 'INVALID_TITLE', 'Tytuł galerii musi mieć od 1 do 150 znaków.');
        }

        $litespeedPrefix = rtrim(trim(Request::scalarString($body, 'litespeedInternalPrefix')), '/');
        if ($litespeedPrefix !== '') {
            if (str_contains($litespeedPrefix, '..') || preg_match('/\A\/[a-zA-Z0-9_\/-]{1,120}\z/', $litespeedPrefix) !== 1) {
                throw new ApiException(
                    400,
                    'INVALID_LITESPEED_PREFIX',
                    'Prefix LiteSpeed musi zaczynać się od "/" i zawierać wyłącznie litery, cyfry, _, -, / (bez "..").'
                );
            }
        }

        $pairs = [
            'GALLERY_TITLE' => $galleryTitle,
            'CONTACT_TELEGRAM' => trim(Request::scalarString($body, 'contactTelegram')),
            'CONTACT_WHATSAPP' => trim(Request::scalarString($body, 'contactWhatsapp')),
            'CONTACT_INSTAGRAM' => trim(Request::scalarString($body, 'contactInstagram')),
            'CONTACT_FACEBOOK' => trim(Request::scalarString($body, 'contactFacebook')),
            'CONTACT_SIGNAL' => trim(Request::scalarString($body, 'contactSignal')),
            'TELEGRAM_BOT_ENABLED' => !empty($body['telegramBotEnabled']) ? '1' : '0',
            'TELEGRAM_BOT_TOKEN' => trim(Request::scalarString($body, 'telegramBotToken')),
            'TELEGRAM_CHAT_ID' => trim(Request::scalarString($body, 'telegramChatId')),
            'LITESPEED_INTERNAL_PREFIX' => $litespeedPrefix,
        ];

        $this->settings->setMany($pairs);
        $this->logger->log('info', 'Zaktualizowano ustawienia systemu', 'admin', array_keys($pairs), $request->ip());

        return Response::json([
            'settings' => $this->settings->getPublicSettingsView(),
        ]);
    }

    public function changePassword(Request $request): Response
    {
        $this->guard->requireAdminSessionOnly($request, true);
        $body = $request->json();

        $currentPassword = Request::scalarString($body, 'currentPassword');
        $newPassword = Request::scalarString($body, 'newPassword');

        $this->settings->changeAdminPassword($currentPassword, $newPassword, $this->session);
        $this->logger->log('info', 'Zmieniono hasło administratora i przeliczono sejf', 'admin', null, $request->ip());

        return Response::json(['passwordUpdated' => true]);
    }

    public function backupDb(Request $request): Response
    {
        $this->guard->requireAdminSessionOnly($request, false);
        $this->config->ensureStorageDirs();

        $tmpBackup = $this->config->dataDir() . DIRECTORY_SEPARATOR . 'backup_' . bin2hex(random_bytes(8)) . '.sqlite';
        ignore_user_abort(true);
        register_shutdown_function(static function () use ($tmpBackup): void {
            if (is_file($tmpBackup)) {
                @unlink($tmpBackup);
            }
        });

        $quotedPath = $this->db->pdo()->quote($tmpBackup);
        $this->db->pdo()->exec('VACUUM INTO ' . $quotedPath);

        $this->logger->log('info', 'Pobrano kopię zapasową bazy SQLite', 'admin', null, $request->ip());

        return Response::file(
            $tmpBackup,
            'application/x-sqlite3',
            'photo_proofing_v2_' . gmdate('Y-m-d_H-i-s') . '.sqlite',
            false,
            null,
            static function () use ($tmpBackup): void {
                if (is_file($tmpBackup)) {
                    @unlink($tmpBackup);
                }
            }
        );
    }
}
