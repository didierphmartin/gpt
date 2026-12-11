<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Middleware;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Middleware\CorsMiddleware;

class CorsMiddlewareTest extends TestCase
{
    public function test_wildcard_answers_every_origin(): void
    {
        $this->assertSame('*', (new CorsMiddleware(['allowed_origins' => ['*']]))->allowOriginFor('https://evil.example'));
        $this->assertSame('*', (new CorsMiddleware())->allowOriginFor(null));   // the default stays as it was
    }

    public function test_listed_origin_is_echoed_and_others_get_the_first(): void
    {
        $cors = new CorsMiddleware(['allowed_origins' => ['https://a.example', 'https://b.example']]);
        $this->assertSame('https://b.example', $cors->allowOriginFor('https://b.example'));
        $this->assertSame('https://a.example', $cors->allowOriginFor('https://evil.example'));
    }

    /** The individual edition: no other site may read its API, so no header at all (not '*'). */
    public function test_no_allowed_origin_sends_no_header(): void
    {
        $cors = new CorsMiddleware(['allowed_origins' => []]);
        $this->assertNull($cors->allowOriginFor('https://evil.example'));
        $this->assertNull($cors->allowOriginFor(null));
    }
}
