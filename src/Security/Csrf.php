<?php

declare(strict_types=1);

namespace PhotoProofing\Security;

use PhotoProofing\Http\Request;

final class Csrf
{
    public static function token(Session $session): string
    {
        $existing = $session->get('csrf_token');
        if (is_string($existing) && strlen($existing) === 64) {
            return $existing;
        }
        $token = bin2hex(random_bytes(32));
        $session->set('csrf_token', $token);
        return $token;
    }

    public static function verify(Session $session, Request $request): bool
    {
        $expected = $session->get('csrf_token');
        if (!is_string($expected) || $expected === '') {
            return false;
        }

        $provided = $request->header('x-csrf-token') ?? $request->postField('_csrf');
        if (!is_string($provided) || $provided === '') {
            return false;
        }

        return hash_equals($expected, $provided);
    }
}
