<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Middleware;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Middleware\MiddlewareProcessor;

/** The individual edition has no sign-in: its credential routes do not exist and only a few stay open. */
class EditionRoutesTest extends TestCase
{
    private const INDIVIDUAL = ['edition' => 'individual', 'auto_signin' => true];

    private function patterns(array $config): array
    {
        return array_column(MiddlewareProcessor::publicRoutesFor($config), 'pattern');
    }

    public function test_individual_keeps_only_the_browsers_way_in_and_token_callers_open(): void
    {
        $this->assertEqualsCanonicalizing([
            '/api/v1/auth/local-session', '/api/v1/evi/webhook', '/api/v1/mcp/app', '/api/mcp-app.php',
            '/api/v1/scheduler/run', '/',
        ], $this->patterns(self::INDIVIDUAL));
    }

    public function test_other_editions_keep_sign_in_open(): void
    {
        // individual published on the network: automatic sign-in is off, the password is the way in
        foreach ([[], ['edition' => ''], ['edition' => 'corporate'], ['edition' => 'individual', 'auto_signin' => false]] as $config) {
            $p = $this->patterns($config);
            foreach (['/api/v1/auth', '/api/v1/auth/login', '/api/v1/auth/register', '/api/v1/models/catalog',
                      '/api/v1/webauthn/challenge', '/api/v1/setup/status'] as $route) {
                $this->assertContains($route, $p, "$route on " . json_encode($config));
            }
        }
    }

    /** @dataProvider closedRequests */
    public function test_credential_sign_in_is_closed_in_individual(array $request): void
    {
        $this->assertTrue(MiddlewareProcessor::isClosedFor(self::INDIVIDUAL, $request));
        $this->assertFalse(MiddlewareProcessor::isClosedFor(['edition' => ''], $request));
        $this->assertFalse(MiddlewareProcessor::isClosedFor(['edition' => 'corporate'], $request));
        $this->assertFalse(MiddlewareProcessor::isClosedFor(['edition' => 'individual', 'auto_signin' => false], $request));
    }

    public static function closedRequests(): array
    {
        $post = fn(string $uri, array $body = []) => [['method' => 'POST', 'uri' => $uri, 'body' => $body]];
        return [
            'login' => $post('/api/v1/auth/login'),
            'register' => $post('/api/v1/auth/register'),
            'register, trailing slash' => $post('/api/v1/auth/register/'),
            'firebase' => $post('/api/v1/auth/firebase'),
            'webauthn challenge' => $post('/api/v1/webauthn/challenge'),
            'webauthn authenticate' => $post('/api/v1/webauthn/authenticate'),
            'setup admin' => $post('/api/v1/setup/admin'),
            'setup status' => [['method' => 'GET', 'uri' => '/api/v1/setup/status', 'body' => []]],
            'legacy login' => $post('/api/v1/auth', ['action' => 'login']),
            'legacy register' => $post('/api/v1/auth', ['action' => 'register']),
            'legacy firebase' => $post('/api/v1/auth', ['action' => 'firebase']),
            'legacy sso' => $post('/api/v1/auth', ['action' => 'sso_exchange']),
        ];
    }

    public function test_what_stays_in_individual(): void
    {
        foreach ([
            ['method' => 'POST', 'uri' => '/api/v1/auth/local-session', 'body' => []],
            ['method' => 'POST', 'uri' => '/api/v1/auth', 'body' => ['action' => 'verify']],
            ['method' => 'POST', 'uri' => '/api/v1/auth', 'body' => ['action' => 'generate_app_key']],
            ['method' => 'POST', 'uri' => '/api/v1/auth/logout', 'body' => []],
            ['method' => 'GET', 'uri' => '/api/v1/models/catalog', 'body' => []],
        ] as $request) {
            $this->assertFalse(MiddlewareProcessor::isClosedFor(self::INDIVIDUAL, $request), $request['uri']);
        }
    }
}
