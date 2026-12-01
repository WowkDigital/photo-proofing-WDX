<?php

declare(strict_types=1);

use PhotoProofing\Config;
use PhotoProofing\Controllers\AlbumController;
use PhotoProofing\Controllers\ApiTokenController;
use PhotoProofing\Controllers\AuthController;
use PhotoProofing\Controllers\PhotoController;
use PhotoProofing\Controllers\SelectionController;
use PhotoProofing\Controllers\SettingsController;
use PhotoProofing\Controllers\SystemController;
use PhotoProofing\Controllers\VaultController;
use PhotoProofing\Database;
use PhotoProofing\Http\ApiException;
use PhotoProofing\Http\Request;
use PhotoProofing\Http\Response;
use PhotoProofing\Http\Router;
use PhotoProofing\Security\ApiTokenAuth;
use PhotoProofing\Security\AuthGuard;
use PhotoProofing\Security\RateLimiter;
use PhotoProofing\Security\Session;
use PhotoProofing\Services\AuditLogger;
use PhotoProofing\Services\PhotoStorage;
use PhotoProofing\Services\SettingsService;
use PhotoProofing\Services\TelegramService;
use PhotoProofing\Services\ThumbBundleService;
use PhotoProofing\Services\WebhookService;

require_once __DIR__ . '/../src/autoload.php';

try {
    $config = new Config();
    $db = new Database($config);
    $session = new Session();
    $rateLimiter = new RateLimiter($db);
    $tokenAuth = new ApiTokenAuth($db);
    $logger = new AuditLogger($db, $config);
    $settings = new SettingsService($db);
    $guard = new AuthGuard($session, $tokenAuth, $settings);
    $storage = new PhotoStorage($config);
    $bundles = new ThumbBundleService($db, $storage);
    $telegram = new TelegramService($settings, $logger);
    $webhook = new WebhookService($settings, $logger);

    $systemCtrl = new SystemController($config, $db, $settings, $guard, $logger);
    $authCtrl = new AuthController($db, $session, $rateLimiter, $settings, $logger);
    $tokenCtrl = new ApiTokenController($guard, $tokenAuth, $logger);
    $albumCtrl = new AlbumController($db, $guard, $session, $storage, $settings, $logger);
    $photoCtrl = new PhotoController($config, $db, $guard, $session, $storage, $bundles, $settings, $logger, $webhook);
    $vaultCtrl = new VaultController($db, $guard, $session, $settings);
    $selectionCtrl = new SelectionController($db, $guard, $session, $rateLimiter, $logger, $telegram);
    $settingsCtrl = new SettingsController($config, $db, $guard, $session, $settings, $logger);

    $router = new Router();

    // System & Setup
    $router->add('GET', '/api/v1/system/status', [$systemCtrl, 'status']);
    $router->add('POST', '/api/v1/system/setup', [$systemCtrl, 'setup']);
    $router->add('GET', '/api/v1/diagnostics', [$systemCtrl, 'diagnostics']);
    $router->add('POST', '/api/v1/diagnostics/test', [$systemCtrl, 'runTest']);

    // Auth & Tokens
    $router->add('GET', '/api/v1/auth/me', [$authCtrl, 'me']);
    $router->add('POST', '/api/v1/auth/login', [$authCtrl, 'login']);
    $router->add('POST', '/api/v1/auth/logout', [$authCtrl, 'logout']);
    $router->add('GET', '/api/v1/tokens', [$tokenCtrl, 'index']);
    $router->add('POST', '/api/v1/tokens', [$tokenCtrl, 'create']);
    $router->add('DELETE', '/api/v1/tokens/{id}', [$tokenCtrl, 'revoke']);

    // Albums (Admin / API Token)
    $router->add('GET', '/api/v1/albums', [$albumCtrl, 'index']);
    $router->add('POST', '/api/v1/albums', [$albumCtrl, 'create']);
    $router->add('GET', '/api/v1/albums/{id}', [$albumCtrl, 'show']);
    $router->add('PATCH', '/api/v1/albums/{id}', [$albumCtrl, 'update']);
    $router->add('DELETE', '/api/v1/albums/{id}', [$albumCtrl, 'delete']);

    // Photos & Metadata (Admin / API Token)
    $router->add('GET', '/api/v1/albums/{id}/photos', [$photoCtrl, 'adminList']);
    $router->add('POST', '/api/v1/albums/{id}/photos', [$photoCtrl, 'upload']);
    $router->add('POST', '/api/v1/albums/{id}/photos/bulk-delete', [$photoCtrl, 'bulkDelete']);
    $router->add('GET', '/api/v1/albums/{id}/photos/{photoId}/file', [$photoCtrl, 'adminFile']);
    $router->add('GET', '/api/v1/albums/{id}/thumb-bundles/{hash}', [$photoCtrl, 'adminThumbBundle']);
    $router->add('PATCH', '/api/v1/photos/{id}/meta', [$photoCtrl, 'updateMeta']);
    $router->add('DELETE', '/api/v1/photos/{id}', [$photoCtrl, 'deleteSingle']);
    $router->add('GET', '/api/v1/ai/queue', [$photoCtrl, 'aiQueue']);
    $router->add('POST', '/api/v1/ai/queue/claim', [$photoCtrl, 'aiClaim']);
    $router->add('POST', '/api/v1/albums/{id}/notify-worker', [$photoCtrl, 'notifyWorker']);

    // Key Vault (Admin Session Only)
    $router->add('GET', '/api/v1/vault', [$vaultCtrl, 'index']);
    $router->add('POST', '/api/v1/vault', [$vaultCtrl, 'store']);
    $router->add('DELETE', '/api/v1/vault/{keyHash}', [$vaultCtrl, 'delete']);

    // Selections (Admin / API Token)
    $router->add('GET', '/api/v1/selections', [$selectionCtrl, 'adminList']);
    $router->add('PATCH', '/api/v1/selections/{id}', [$selectionCtrl, 'updateStatus']);
    $router->add('DELETE', '/api/v1/selections/{id}', [$selectionCtrl, 'delete']);

    // Settings & Backup
    $router->add('GET', '/api/v1/settings', [$settingsCtrl, 'index']);
    $router->add('PUT', '/api/v1/settings', [$settingsCtrl, 'update']);
    $router->add('PUT', '/api/v1/settings/password', [$settingsCtrl, 'changePassword']);
    $router->add('GET', '/api/v1/settings/backup-db', [$settingsCtrl, 'backupDb']);

    // Public Client Endpoints
    $router->add('GET', '/api/v1/public/albums/{slug}', [$albumCtrl, 'publicShow']);
    $router->add('POST', '/api/v1/public/albums/{slug}/unlock', [$authCtrl, 'unlockAlbum']);
    $router->add('POST', '/api/v1/public/albums/{slug}/lock', [$authCtrl, 'lockAlbum']);
    $router->add('GET', '/api/v1/public/albums/{slug}/photos', [$photoCtrl, 'publicList']);
    $router->add('GET', '/api/v1/public/albums/{slug}/photos/{photoId}/file', [$photoCtrl, 'publicFile']);
    $router->add('GET', '/api/v1/public/albums/{slug}/thumb-bundles/{hash}', [$photoCtrl, 'publicThumbBundle']);
    $router->add('POST', '/api/v1/public/albums/{slug}/selections', [$selectionCtrl, 'publicSubmit']);

    $request = new Request();
    $response = $router->dispatch($request);
    $response->send();
} catch (ApiException $e) {
    Response::error($e->errorCode, $e->getMessage(), $e->statusCode, $e->details, $e->headers)->send();
} catch (\Throwable $e) {
    error_log('Unhandled API error: ' . $e->getMessage() . ' in ' . $e->getFile() . ':' . $e->getLine());
    Response::error('INTERNAL_ERROR', 'Wystąpił wewnętrzny błąd serwera.', 500)->send();
}
