<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Middleware;

use Quantis\AIPortfolioAssistant\Services\Edition;

/**
 * Middleware Processor
 *
 * Orchestrates the middleware pipeline for handling requests.
 * Processes CORS, authentication, and other middleware in order.
 */
class MiddlewareProcessor
{
    private CorsMiddleware $corsMiddleware;
    private AuthMiddleware $authMiddleware;
    private array $config;

    /**
     * Public routes that don't require authentication
     */
    private const PUBLIC_ROUTES = [
        // Authentication routes (must be public)
        ['pattern' => '/api/v1/auth', 'methods' => ['POST']], // Legacy action-based auth
        ['pattern' => '/api/v1/auth/login', 'methods' => ['POST']],
        ['pattern' => '/api/v1/auth/local-session', 'methods' => ['POST']],   // checks its caller itself
        ['pattern' => '/api/v1/auth/register', 'methods' => ['POST']],
        ['pattern' => '/api/v1/auth/firebase', 'methods' => ['POST']],
        ['pattern' => '/api/v1/auth/verify', 'methods' => ['POST']],
        ['pattern' => '/api/v1/auth/logout', 'methods' => ['POST']],
        // EVI webhook (external callback)
        ['pattern' => '/api/v1/evi/webhook', 'methods' => ['POST']],
        // MCP App (serves HTML in iframe, cannot send auth headers): the controller
        // requires a short-lived ticket instead, minted by the authenticated /mcp/app-ticket
        ['pattern' => '/api/v1/mcp/app', 'methods' => ['GET']],
        ['pattern' => '/api/mcp-app.php', 'methods' => ['GET']], // Legacy path
        // Scheduler (uses its own token validation for cron access)
        ['pattern' => '/api/v1/scheduler/run', 'methods' => ['POST']],
        // WebAuthn biometric authentication (challenge + authenticate are needed for login)
        ['pattern' => '/api/v1/webauthn/challenge', 'methods' => ['POST']],
        ['pattern' => '/api/v1/webauthn/authenticate', 'methods' => ['POST']],
        // Model catalog (referenced by both gpt and gpt_admin before login flows complete)
        ['pattern' => '/api/v1/models/catalog', 'methods' => ['GET']],
        // Corporate first-run setup; createAdmin refuses once an admin exists.
        ['pattern' => '/api/v1/setup/status', 'methods' => ['GET']],
        ['pattern' => '/api/v1/setup/admin', 'methods' => ['POST']],
        // Health check
        ['pattern' => '/', 'methods' => ['GET']],
    ];

    /**
     * The individual edition has no sign-in: the browser takes its session from /auth/local-session
     * (local only). Every route that signs in with credentials is closed there (404).
     *
     * Only while that automatic sign-in is on (auto_signin: the entrypoint sets it when the port is published
     * on this machine only). Published on the network it is off, and the password is the only way in.
     */
    private const INDIVIDUAL_CLOSED = [
        ['pattern' => '/api/v1/auth/login', 'methods' => ['POST']],
        ['pattern' => '/api/v1/auth/register', 'methods' => ['POST']],
        ['pattern' => '/api/v1/auth/firebase', 'methods' => ['POST']],
        ['pattern' => '/api/v1/webauthn/challenge', 'methods' => ['POST']],
        ['pattern' => '/api/v1/webauthn/authenticate', 'methods' => ['POST']],
        ['pattern' => '/api/v1/setup/status', 'methods' => ['GET']],
        ['pattern' => '/api/v1/setup/admin', 'methods' => ['POST']],
    ];

    /** The sign-in actions of the legacy action route (POST /api/v1/auth), closed in the individual edition. */
    private const INDIVIDUAL_CLOSED_ACTIONS = ['login', 'register', 'firebase', 'sso_exchange'];

    /**
     * And in the individual edition only these stay open without a session: the browser's own way in, the
     * callers that bring their own token (scheduler, EVI webhook, the MCP app ticket) and the health check.
     * The legacy action route, verify, logout and the model catalog need the session there.
     */
    private const INDIVIDUAL_PUBLIC = [
        '/api/v1/auth/local-session', '/api/v1/evi/webhook', '/api/v1/mcp/app', '/api/mcp-app.php',
        '/api/v1/scheduler/run', '/',
    ];

    /** The individual edition with its automatic sign-in on: no credentials anywhere. */
    public static function withoutSignIn(array $config): bool
    {
        return Edition::isIndividual($config) && !empty($config['auto_signin']);
    }

    /** @return list<array{pattern: string, methods: list<string>}> the routes open without a session */
    public static function publicRoutesFor(array $config): array
    {
        if (!self::withoutSignIn($config)) {
            return self::PUBLIC_ROUTES;
        }
        return array_values(array_filter(self::PUBLIC_ROUTES,
            fn(array $r) => in_array($r['pattern'], self::INDIVIDUAL_PUBLIC, true)));
    }

    /** True when this request signs in with credentials on an edition that has none. */
    public static function isClosedFor(array $config, array $request): bool
    {
        if (!self::withoutSignIn($config)) {
            return false;
        }
        $uri = rtrim((string) ($request['uri'] ?? ''), '/');
        $method = strtoupper((string) ($request['method'] ?? 'GET'));
        foreach (self::INDIVIDUAL_CLOSED as $r) {
            if ($uri === $r['pattern'] && in_array($method, $r['methods'], true)) {
                return true;
            }
        }
        $action = $request['body']['action'] ?? null;
        return $uri === '/api/v1/auth' && $method === 'POST'
            && is_string($action) && in_array($action, self::INDIVIDUAL_CLOSED_ACTIONS, true);
    }

    public function __construct(array $config)
    {
        $this->config = $config;

        // Initialize CORS middleware
        $this->corsMiddleware = new CorsMiddleware($config['cors'] ?? []);

        // Initialize Auth middleware with public routes. The full config
        // is passed so the middleware can lazily open a DB connection for
        // app-key (Authorization: AppKey …) validation.
        $jwtSecret = (string) ($config['auth']['jwt_secret'] ?? '');
        if ($jwtSecret === '') {
            // Fail closed: refuse to run the auth pipeline with no/weak secret.
            throw new \RuntimeException('JWT secret is not configured (set JWT_SECRET).');
        }
        $this->authMiddleware = new AuthMiddleware($jwtSecret, self::publicRoutesFor($config), $config);
    }

    /**
     * Process request through middleware pipeline
     *
     * @param array $request Request data
     * @return array Processed request or error response
     */
    public function process(array $request): array
    {
        // 1. Process CORS
        $corsResult = $this->corsMiddleware->handle($request);
        if ($corsResult !== null) {
            // This is an OPTIONS preflight response
            return [
                'handled' => true,
                'response' => $corsResult
            ];
        }

        // 2. Sign-in routes of an edition without sign-in do not exist
        if (self::isClosedFor($this->config, $request)) {
            return [
                'handled' => true,
                'response' => ['error' => true, 'status_code' => 404, 'body' => ['success' => false, 'message' => 'Not found']],
            ];
        }

        // 3. Process Authentication
        $authResult = $this->authMiddleware->handle($request);
        if (isset($authResult['error']) && $authResult['error'] === true) {
            return [
                'handled' => true,
                'response' => $authResult
            ];
        }

        // Return the processed request with user_id injected
        return [
            'handled' => false,
            'request' => $authResult
        ];
    }

    /** The URL folder of the backend's index.php ("/gpt/backend/index.php" → "/gpt/backend"). */
    public static function basePath(string $scriptName): string
    {
        $dir = rtrim(str_replace('\\', '/', dirname($scriptName)), '/');
        return str_ends_with($dir, '/backend') ? $dir : '/gpt/backend';
    }

    /**
     * Build request array from PHP globals
     */
    public static function buildRequest(): array
    {
        $method = $_SERVER['REQUEST_METHOD'];
        $uri = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);

        // Remove base path to get relative URI: the folder index.php is served from
        // (/gpt/backend, or a worktree such as /gpt-skill-mcp/backend), /gpt/backend if unknown.
        $basePath = self::basePath($_SERVER['SCRIPT_NAME'] ?? '');
        if (str_starts_with($uri, $basePath)) {
            $uri = substr($uri, strlen($basePath));
        }

        // Ensure URI starts with /
        if (empty($uri) || $uri[0] !== '/') {
            $uri = '/' . $uri;
        }

        // Get headers
        $headers = self::getAllHeaders();

        // Get query parameters
        $query = $_GET;

        // Get request body
        $rawBody = file_get_contents('php://input');
        $body = json_decode($rawBody, true) ?? [];

        return [
            'method' => $method,
            'uri' => $uri,
            'headers' => $headers,
            'query' => $query,
            'body' => $body,
            'raw_body' => $rawBody,
        ];
    }

    /**
     * Get all headers (with polyfill)
     */
    private static function getAllHeaders(): array
    {
        if (function_exists('getallheaders')) {
            $headers = getallheaders();
            return is_array($headers) ? $headers : [];
        }

        $headers = [];
        foreach ($_SERVER as $name => $value) {
            if (substr($name, 0, 5) === 'HTTP_') {
                $headerName = str_replace(' ', '-', ucwords(strtolower(str_replace('_', ' ', substr($name, 5)))));
                $headers[$headerName] = $value;
            }
        }
        return $headers;
    }

    /**
     * Send JSON response
     */
    public static function sendResponse(array $response): void
    {
        $statusCode = $response['status_code'] ?? 200;
        $body = $response['body'] ?? [];
        $headers = $response['headers'] ?? [];

        http_response_code($statusCode);

        foreach ($headers as $name => $value) {
            header("{$name}: {$value}");
        }

        if (!empty($body)) {
            header('Content-Type: application/json');
            echo json_encode($body);
        }
    }

    /**
     * Get CORS middleware (for setting headers before streaming)
     */
    public function getCorsMiddleware(): CorsMiddleware
    {
        return $this->corsMiddleware;
    }
}
