<?php

declare(strict_types=1);

namespace PhotoProofing\Security;

use PhotoProofing\Http\ApiException;
use PhotoProofing\Http\Request;
use PhotoProofing\Services\SettingsService;

final class AuthGuard
{
    public function __construct(
        private readonly Session $session,
        private readonly ApiTokenAuth $tokenAuth,
        private readonly SettingsService $settings
    ) {
    }

    /**
     * @return array{type: 'session'|'token', actor: string, tokenId?: int}
     */
    public function requireAdminOrToken(Request $request, ?string $requiredScope = null): array
    {
        $bearer = $request->bearerToken();
        if ($bearer !== null) {
            $tokenInfo = $this->tokenAuth->authenticate($bearer);
            if ($tokenInfo === null) {
                throw new ApiException(401, 'INVALID_TOKEN', 'Nieprawidłowy, wygasły lub unieważniony token API.');
            }
            if ($requiredScope !== null && !$this->tokenAuth->hasScope($tokenInfo, $requiredScope)) {
                throw new ApiException(403, 'INSUFFICIENT_SCOPE', 'Token API nie posiada wymaganego uprawnienia: ' . $requiredScope);
            }
            return [
                'type' => 'token',
                'actor' => 'token:' . $tokenInfo['name'],
                'tokenId' => $tokenInfo['id'],
            ];
        }

        if (!$this->session->isAdmin()) {
            throw new ApiException(401, 'UNAUTHORIZED', 'Wymagane logowanie administratora lub token API.');
        }

        $this->assertValidSessionEpoch();

        if ($request->isStateChanging() && !Csrf::verify($this->session, $request)) {
            throw new ApiException(403, 'INVALID_CSRF', 'Nieprawidłowy lub brakujący token CSRF.');
        }

        return [
            'type' => 'session',
            'actor' => 'admin',
        ];
    }

    public function requireAdminSessionOnly(Request $request, bool $requireCsrf = true): void
    {
        if ($request->bearerToken() !== null) {
            throw new ApiException(403, 'SESSION_ONLY', 'Ta operacja wymaga aktywnej sesji administratora w przeglądarce.');
        }

        if (!$this->session->isAdmin()) {
            throw new ApiException(401, 'UNAUTHORIZED', 'Wymagane logowanie administratora.');
        }

        $this->assertValidSessionEpoch();

        if ($requireCsrf && $request->isStateChanging() && !Csrf::verify($this->session, $request)) {
            throw new ApiException(403, 'INVALID_CSRF', 'Nieprawidłowy lub brakujący token CSRF.');
        }
    }

    private function assertValidSessionEpoch(): void
    {
        $expectedEpoch = $this->settings->get('ADMIN_AUTH_EPOCH');
        $sessionEpoch = $this->session->getAdminAuthEpoch();
        if ($expectedEpoch !== '' && !hash_equals($expectedEpoch, $sessionEpoch)) {
            $this->session->clearAdmin();
            throw new ApiException(401, 'SESSION_EXPIRED', 'Sesja wygasła po zmianie hasła administratora.');
        }
    }
}
