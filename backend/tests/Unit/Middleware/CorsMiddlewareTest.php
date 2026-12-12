<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Middleware;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Middleware\CorsMiddleware;

class CorsMiddlewareTest extends TestCase
{
    /** Every edition by default: the app's pages are same-origin, so no other site may read the API. */
    public function test_by_default_no_origin_gets_a_header(): void
    {
        $cors = new CorsMiddleware();
        $this->assertNull($cors->allowOriginFor('https://evil.example'));
        $this->assertNull($cors->allowOriginFor('http://localhost:3000'));
        $this->assertNull($cors->allowOriginFor(null));
        $this->assertNull((new CorsMiddleware(['allowed_origins' => []]))->allowOriginFor('https://evil.example'));
    }

    public function test_a_listed_origin_is_echoed_and_no_other(): void
    {
        $cors = new CorsMiddleware(['allowed_origins' => ['https://a.example', 'https://b.example']]);
        $this->assertSame('https://b.example', $cors->allowOriginFor('https://b.example'));
        $this->assertNull($cors->allowOriginFor('https://evil.example'));
        $this->assertNull($cors->allowOriginFor(null));
    }

    /** '*' only when an install lists it on purpose. */
    public function test_wildcard_only_when_listed(): void
    {
        $this->assertSame('*', (new CorsMiddleware(['allowed_origins' => ['*']]))->allowOriginFor('https://x.example'));
    }

    /** ai_config.php reads CORS_ALLOWED_ORIGINS for every edition; unset gives none. */
    public function test_config_reads_the_list_for_every_edition(): void
    {
        $saved = $_ENV;
        try {
            foreach (['individual', 'corporate', ''] as $edition) {
                $_ENV['GPT_EDITION'] = $edition;
                unset($_ENV['CORS_ALLOWED_ORIGINS']);
                $this->assertSame([], (require __DIR__ . '/../../../config/ai_config.php')['cors']['allowed_origins']);
                $_ENV['CORS_ALLOWED_ORIGINS'] = ' https://a.example , https://b.example ,';
                $this->assertSame(['https://a.example', 'https://b.example'],
                    (require __DIR__ . '/../../../config/ai_config.php')['cors']['allowed_origins']);
            }
        } finally {
            $_ENV = $saved;
        }
    }
}
