<?php

declare(strict_types=1);

namespace PhotoProofing\Http;

final class Router
{
    /** @var list<array{method: string, regex: string, handler: callable}> */
    private array $routes = [];

    public function add(string $method, string $pattern, callable $handler): void
    {
        $regex = preg_replace_callback('/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/', static function (array $m): string {
            return '(?P<' . $m[1] . '>[^/]+)';
        }, $pattern);

        $this->routes[] = [
            'method' => strtoupper($method),
            'regex' => '#\A' . $regex . '\z#',
            'handler' => $handler,
        ];
    }

    public function dispatch(Request $request): Response
    {
        $pathMatched = false;

        foreach ($this->routes as $route) {
            if (preg_match($route['regex'], $request->path, $matches) !== 1) {
                continue;
            }
            $pathMatched = true;
            if ($route['method'] !== $request->method) {
                continue;
            }

            $params = [];
            foreach ($matches as $k => $v) {
                if (is_string($k)) {
                    $params[$k] = rawurldecode($v);
                }
            }

            $result = ($route['handler'])($request, $params);
            if (!$result instanceof Response) {
                throw new \RuntimeException('Kontroler musi zwrócić obiekt Response.');
            }
            return $result;
        }

        if ($pathMatched) {
            return Response::error('METHOD_NOT_ALLOWED', 'Niedozwolona metoda HTTP dla tego zasobu.', 405);
        }

        return Response::error('NOT_FOUND', 'Nie znaleziono endpointu API.', 404);
    }
}
