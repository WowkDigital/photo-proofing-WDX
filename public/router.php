<?php

declare(strict_types=1);

$uriPath = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
$uriPath = is_string($uriPath) ? $uriPath : '/';

if ($uriPath === '/api' || str_starts_with($uriPath, '/api/')) {
    require __DIR__ . '/api.php';
    return true;
}

if ($uriPath === '/router.php') {
    http_response_code(403);
    echo 'Forbidden';
    return true;
}

$publicFile = realpath(__DIR__ . $uriPath);
$publicRoot = realpath(__DIR__);
if (
    $publicFile !== false
    && $publicRoot !== false
    && str_starts_with($publicFile, $publicRoot . DIRECTORY_SEPARATOR)
    && is_file($publicFile)
) {
    return false;
}

$indexFile = __DIR__ . '/index.html';
if (is_file($indexFile)) {
    header('Content-Type: text/html; charset=utf-8');
    readfile($indexFile);
    return true;
}

http_response_code(404);
echo 'Not Found';
return true;
