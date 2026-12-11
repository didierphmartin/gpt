<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Controllers;

use PDO;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Controllers\AuthController;

/**
 * The individual edition signs its one user in without a password in the page: POST /auth/local-session hands out
 * the admin's session to a page served from this machine, and to nobody else.
 */
class LocalSessionTest extends TestCase
{
    private function controller(string $edition = 'individual', bool $autoSignin = true): AuthController
    {
        $db = new PDO('sqlite::memory:');
        $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $db->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE, PDO::FETCH_ASSOC);
        $db->sqliteCreateFunction('NOW', fn () => date('Y-m-d H:i:s'), 0);   // MySQL's, which a sign-in records
        $db->exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, password TEXT, role TEXT,
                   kind TEXT, first_name TEXT, last_name TEXT, plan TEXT, provider TEXT, created_at TEXT,
                   app_key_prefix TEXT, app_key_created_at TEXT, last_login TEXT)');
        $db->exec("INSERT INTO users (email, password, role, kind) VALUES ('robot@localhost', 'x', 'admin', 'service')");
        $db->exec("INSERT INTO users (email, password, role, kind) VALUES ('admin@localhost', 'x', 'admin', 'person')");
        $db->exec("INSERT INTO users (email, password, role, kind) VALUES ('later@localhost', 'x', 'admin', 'person')");
        return new AuthController($db, [
            'edition' => $edition,
            'auto_signin' => $autoSignin,
            'auth' => ['jwt_secret' => 'test-secret-0123456789-0123456789'],
        ]);
    }

    private function request(array $headers): array
    {
        return ['method' => 'POST', 'uri' => '/api/v1/auth/local-session', 'headers' => $headers, 'body' => []];
    }

    public function test_a_page_on_this_machine_gets_the_admin_session(): void
    {
        foreach (['localhost:8080', '127.0.0.1:8080', '[::1]:8080', 'LOCALHOST'] as $host) {
            $r = $this->controller()->localSession($this->request([
                'Host' => $host, 'Sec-Fetch-Site' => 'same-origin', 'Origin' => 'http://' . $host,
            ]));
            $this->assertSame(200, $r['status_code'], $host);
            $this->assertSame('admin@localhost', $r['data']['user']['email'], $host);   // the first person, not the robot
            $this->assertNotEmpty($r['data']['access_token']);
            $this->assertNotEmpty($r['data']['refresh_token']);
        }
    }

    public function test_header_names_are_case_insensitive(): void
    {
        $r = $this->controller()->localSession($this->request(['host' => 'localhost:8080', 'sec-fetch-site' => 'same-origin']));
        $this->assertSame(200, $r['status_code']);
    }

    /** DNS rebinding: the attacker's name resolves to 127.0.0.1, and the browser sends that name. */
    public function test_foreign_host_is_refused(): void
    {
        foreach (['evil.example:8080', 'localhost.evil.example', '10.0.0.5:8080', ''] as $host) {
            $r = $this->controller()->localSession($this->request(['Host' => $host, 'Sec-Fetch-Site' => 'same-origin']));
            $this->assertSame(403, $r['status_code'], $host);
            $this->assertArrayNotHasKey('data', $r, $host);
        }
    }

    public function test_cross_site_request_is_refused(): void
    {
        foreach (['cross-site', 'same-site', 'none'] as $site) {
            $r = $this->controller()->localSession($this->request(['Host' => 'localhost:8080', 'Sec-Fetch-Site' => $site]));
            $this->assertSame(403, $r['status_code'], $site);
        }
    }

    public function test_foreign_origin_is_refused(): void
    {
        foreach (['https://evil.example', 'null', 'http://localhost:9999'] as $origin) {
            $r = $this->controller()->localSession($this->request(['Host' => 'localhost:8080', 'Origin' => $origin]));
            $this->assertSame(403, $r['status_code'], $origin);
        }
    }

    public function test_only_the_individual_edition_with_auto_signin_on(): void
    {
        $local = ['Host' => 'localhost:8080', 'Sec-Fetch-Site' => 'same-origin'];
        foreach ([['', true], ['corporate', true], ['individual', false]] as [$edition, $auto]) {
            $r = $this->controller($edition, $auto)->localSession($this->request($local));
            $this->assertSame(404, $r['status_code'], "$edition/" . var_export($auto, true));
            $this->assertArrayNotHasKey('data', $r);
        }
    }
}
