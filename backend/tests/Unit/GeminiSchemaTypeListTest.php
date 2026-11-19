<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Providers\GeminiProvider;
use Quantis\AIPortfolioAssistant\Providers\OpenAIProvider;

/**
 * Gemini refuses JSON Schema's list form of "type" (["string", "null"]) with
 * "Proto field is not repeating, cannot start list". Tool schemas from MCP
 * servers use it, so the Gemini cleaners keep one type.
 */
final class GeminiSchemaTypeListTest extends TestCase
{
    private const SCHEMA = [
        'type' => 'object',
        'properties' => [
            'prompt' => ['type' => ['string', 'null'], 'description' => 'What to draw'],
            'size' => ['type' => ['null', 'integer']],
            'tags' => ['type' => ['array', 'null'], 'items' => ['type' => ['string', 'null']]],
            'odd' => ['type' => ['null']],
            'to' => ['type' => ['string', 'array'], 'items' => ['type' => 'string']],
            'name' => ['type' => 'string', 'items' => ['type' => 'string'], 'properties' => ['x' => ['type' => 'string']]],
        ],
    ];

    /** @return array<string, array{class-string}> */
    public static function providers(): array
    {
        return ['gemini' => [GeminiProvider::class], 'shared trait' => [OpenAIProvider::class]];
    }

    /** @dataProvider providers */
    public function testListTypesBecomeOneType(string $class): void
    {
        $fix = new \ReflectionMethod($class, 'fixSchemaForGemini');
        $fix->setAccessible(true);
        $out = $fix->invoke(null, self::SCHEMA);
        $p = $out['properties'];
        $this->assertSame('string', $p['prompt']['type']);
        $this->assertSame('integer', $p['size']['type']);
        $this->assertSame('array', $p['tags']['type']);
        $this->assertSame('string', $p['tags']['items']['type']);
        $this->assertSame('string', $p['odd']['type']);
        $this->assertSame('array', $p['to']['type']);          // "one or a list": the list
        $this->assertSame('string', $p['to']['items']['type']);
        $this->assertArrayNotHasKey('items', $p['name']);       // items only on a list
        $this->assertArrayNotHasKey('properties', $p['name']);  // properties only on an object
        foreach ($p as $prop) {
            $this->assertIsString($prop['type']);
        }
    }

    public function testResponseSchemaListTypes(): void
    {
        $ref = new \ReflectionClass(GeminiProvider::class);
        $gemini = $ref->newInstanceWithoutConstructor();
        $clean = $ref->getMethod('sanitizeSchemaForGemini');
        $clean->setAccessible(true);
        $out = $clean->invoke($gemini, self::SCHEMA);
        $this->assertSame('STRING', $out['properties']['prompt']['type']);
        $this->assertSame('STRING', $out['properties']['tags']['items']['type']);
        $this->assertSame('ARRAY', $out['properties']['to']['type']);
    }
}
