<?php
declare(strict_types=1);

/**
 * Encrypts every stored provider key under API_KEYS_SECRET (Services\ApiKeyRekey): admin keys kept in the clear,
 * user keys in the legacy format. Runs on every container start, after schema-sync.php; does nothing once every
 * key is in the current format. Logs counts, never a key. Never blocks Apache from starting.
 *
 * Reads MYSQL_HOST, MYSQL_DATABASE, MYSQL_USER and MYSQL_PASSWORD, and the secrets from backend/.env (the
 * entrypoint renders it just before; the secrets are not in this process's environment).
 */

function out(string $msg): void { echo "[gpt] provider keys: $msg\n"; }

$app = dirname(__DIR__);
require $app . '/backend/vendor/autoload.php';

use Quantis\AIPortfolioAssistant\Services\ApiKeyRekey;

$env = [];
foreach (@file($app . '/backend/.env', FILE_IGNORE_NEW_LINES) ?: [] as $line) {
    if (preg_match('/^(API_KEYS_SECRET|JWT_SECRET)=(.*)$/', $line, $m)) {
        $env[$m[1]] = trim($m[2], " \t\"'");
    }
}
if (($env['API_KEYS_SECRET'] ?? '') === '') {
    out('no API_KEYS_SECRET, left as they are');
    exit(0);
}

try {
    $pdo = new PDO(
        'mysql:host=' . (getenv('MYSQL_HOST') ?: 'db') . ';dbname=' . (getenv('MYSQL_DATABASE') ?: 'gpt_chatbot') . ';charset=utf8mb4',
        getenv('MYSQL_USER') ?: 'gpt',
        getenv('MYSQL_PASSWORD') ?: '',
        [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_TIMEOUT => 10]
    );
    $counts = ApiKeyRekey::run($pdo, ['current' => $env['API_KEYS_SECRET'], 'legacy' => $env['JWT_SECRET'] ?? '']);
} catch (Throwable $e) {
    fwrite(STDERR, '[gpt] provider keys: not encrypted this time: ' . $e->getMessage() . "\n");
    exit(0);
}

foreach ($counts['sealed'] as $table => $n) {
    if ($n > 0) {
        out("$table: $n encrypted");
    }
}
foreach ($counts['unreadable'] as $table => $n) {
    if ($n > 0) {
        out("$table: $n key(s) encrypted under an earlier secret could not be read; re-enter them in the app");
    }
}
