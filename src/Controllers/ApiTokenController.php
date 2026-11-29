<?php

declare(strict_types=1);

namespace PhotoProofing\Controllers;

use PhotoProofing\Http\ApiException;
use PhotoProofing\Http\Request;
use PhotoProofing\Http\Response;
use PhotoProofing\Security\ApiTokenAuth;
use PhotoProofing\Security\AuthGuard;
use PhotoProofing\Services\AuditLogger;

final class ApiTokenController
{
    public function __construct(
        private readonly AuthGuard $guard,
        private readonly ApiTokenAuth $tokenAuth,
        private readonly AuditLogger $logger
    ) {
    }

    public function index(Request $request): Response
    {
        $this->guard->requireAdminSessionOnly($request, false);
        return Response::json([
            'tokens' => $this->tokenAuth->listAll(),
            'allowedScopes' => ApiTokenAuth::ALLOWED_SCOPES,
        ]);
    }

    public function create(Request $request): Response
    {
        $this->guard->requireAdminSessionOnly($request, true);
        $body = $request->json();

        $name = trim(Request::scalarString($body, 'name'));
        if ($name === '' || mb_strlen($name, 'UTF-8') > 100) {
            throw new ApiException(400, 'INVALID_NAME', 'Nazwa tokena musi mieć od 1 do 100 znaków.');
        }

        $scopes = $body['scopes'] ?? null;
        if (!is_array($scopes) || $scopes === []) {
            throw new ApiException(400, 'INVALID_SCOPES', 'Podaj co najmniej jeden zakres uprawnień.');
        }

        $expiresAt = null;
        if (isset($body['expiresAt']) && $body['expiresAt'] !== null && $body['expiresAt'] !== '') {
            if (!is_string($body['expiresAt'])) {
                throw new ApiException(400, 'INVALID_EXPIRY', 'Nieprawidłowy format daty wygaśnięcia.');
            }
            $ts = strtotime($body['expiresAt']);
            if ($ts === false) {
                throw new ApiException(400, 'INVALID_EXPIRY', 'Nieprawidłowa data wygaśnięcia tokena.');
            }
            $expiresAt = gmdate('Y-m-d\TH:i:s\Z', $ts);
        }

        try {
            $created = $this->tokenAuth->create($name, $scopes, $expiresAt);
        } catch (\InvalidArgumentException $e) {
            throw new ApiException(400, 'INVALID_SCOPES', $e->getMessage());
        }

        $this->logger->log('info', 'Utworzono token API', 'admin', ['name' => $name, 'scopes' => $created['scopes']], $request->ip());

        return Response::json($created, 201);
    }

    public function revoke(Request $request, array $params): Response
    {
        $this->guard->requireAdminSessionOnly($request, true);
        $id = filter_var($params['id'] ?? '', FILTER_VALIDATE_INT);
        if (!is_int($id) || $id <= 0) {
            throw new ApiException(400, 'INVALID_ID', 'Nieprawidłowe ID tokena.');
        }

        if (!$this->tokenAuth->revoke($id)) {
            throw new ApiException(404, 'TOKEN_NOT_FOUND', 'Token nie istnieje.');
        }

        $this->logger->log('info', 'Unieważniono token API', 'admin', ['tokenId' => $id], $request->ip());

        return Response::json(['revoked' => true, 'id' => $id]);
    }
}
