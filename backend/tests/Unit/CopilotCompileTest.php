<?php

declare(strict_types=1);

use AgentTeam\Services\ADKGenerator;
use AgentTeam\Services\CompiledPackage;
use AgentTeam\Services\CopilotCompile;
use AgentTeam\Services\LangGraphGenerator;
use AgentTeam\Services\LangGraphPackage;
use AgentTeam\Services\MAFGenerator;
use AgentTeam\Services\NOOAGenerator;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Exceptions\CopilotRefusedException;
use Quantis\AIPortfolioAssistant\Services\CopilotAccess;
use Quantis\AIPortfolioAssistant\Tests\Unit\Support\DispatcherDemoFixture;

/** A workflow compiled while its user chose GitHub Copilot: the models through the package's own bridge copy. */
final class CopilotCompileTest extends TestCase
{
    private const BRIDGE = __DIR__ . '/../../../frontend/assets/py/copilot_bridge.py';

    /** An ADK/MAF/NOOA analysis: two agents on two providers, a playbook, a dispatcher routing with Jev. */
    private function analyzed(): array
    {
        return [
            'workflow' => ['name' => 'Copilot demo', 'description' => 'Routes a request.'],
            'byId' => [
                '1' => ['id' => '1', 'node_type' => 'start', 'config' => ['type' => 'start']],
                '2' => ['id' => '2', 'node_type' => 'agent', 'config' => ['type' => 'agent', 'name' => 'Router']],
                '3' => ['id' => '3', 'node_type' => 'agent', 'config' => ['type' => 'agent', 'name' => 'Writer']],
            ],
            'agents' => [
                '2' => ['name' => 'Router', 'provider' => 'claude', 'model' => 'claude-sonnet-4-5'],
                '3' => ['name' => 'Writer', 'provider' => 'openai', 'model' => 'gpt-5'],
            ],
            'playbooks' => ['4' => ['display' => 'Triage', 'provider' => 'gemini', 'model' => 'gemini-2.5-pro']],
            'decisions' => ['2' => ['decision_question' => 'q', 'routing_mode' => 'jev', 'unclear_branch' => '', 'min_confidence' => 0.5,
                'decision' => [['provider' => 'jev', 'protocol' => 'typesafe', 'url' => 'https://jev', 'model' => 'j',
                    'key_env' => 'JEV_API_KEY', 'url_env' => 'JEV_BASE_URL']]]],
            'serverSlugs' => [],
            'code' => [],
            'startDocuments' => [],
        ];
    }

    private const TARGET = ['key' => 'adk', 'title' => 'Google ADK', 'framework' => ['google-adk']];

    /** @return array<string,string> path => code */
    private function packageFiles(array $analyzed): array
    {
        return array_column(CompiledPackage::files($analyzed, sys_get_temp_dir() . '/no-skills-here', [], self::TARGET), 'code', 'path');
    }

    public function testAgentsBecomeCopilotKeepingModels(): void
    {
        $a = CopilotCompile::apply($this->analyzed());
        $this->assertSame('copilot', $a['llm_access']);
        $this->assertSame(['copilot', 'claude-sonnet-4-5'], [$a['agents']['2']['provider'], $a['agents']['2']['model']]);
        $this->assertSame(['copilot', 'gpt-5'], [$a['agents']['3']['provider'], $a['agents']['3']['model']]);
        $this->assertSame(['copilot', 'gemini-2.5-pro'], [$a['playbooks']['4']['provider'], $a['playbooks']['4']['model']]);
    }

    public function testLangGraphFactsBecomeCopilotToo(): void
    {
        $facts = ['agentData' => ['2' => ['provider' => 'claude', 'model' => 'm1', 'dispatch' => ['3'], 'routing_mode' => 'jev',
            'decision' => [['key_env' => 'JEV_API_KEY', 'url_env' => 'JEV_BASE_URL']]]],
            'playbookData' => ['4' => ['provider' => 'openai', 'model' => 'm2']], 'byId' => []];
        $f = CopilotCompile::apply($facts);
        $this->assertSame(['copilot', 'm1', 'llm', []], [$f['agentData']['2']['provider'], $f['agentData']['2']['model'],
            $f['agentData']['2']['routing_mode'], $f['agentData']['2']['decision']]);
        $this->assertSame('copilot', $f['playbookData']['4']['provider']);
        $this->assertSame(['keys' => [], 'decision' => []], array_intersect_key(LangGraphPackage::envVariables($f), ['keys' => 1, 'decision' => 1]));
    }

    public function testDispatcherRoutesLlm(): void
    {
        $a = CopilotCompile::apply($this->analyzed());
        $this->assertSame('llm', $a['decisions']['2']['routing_mode']);
        $this->assertSame([], $a['decisions']['2']['decision']);
    }

    public function testPackageCarriesBridgeByteIdentical(): void
    {
        $files = $this->packageFiles(CopilotCompile::apply($this->analyzed()));
        $this->assertArrayHasKey('copilot_bridge.py', $files);
        $this->assertSame(file_get_contents(self::BRIDGE), $files['copilot_bridge.py']);
        $single = array_column(CompiledPackage::singleFiles(CopilotCompile::apply($this->analyzed()), self::TARGET, 'copilot_demo_adk.py'), 'code', 'path');
        $this->assertSame(file_get_contents(self::BRIDGE), $single['copilot_bridge.py']);
    }

    public function testKeysPackageHasNoBridge(): void
    {
        $files = $this->packageFiles($this->analyzed());
        $this->assertArrayNotHasKey('copilot_bridge.py', $files);
        $this->assertStringNotContainsString('copilot', $files['requirements.txt']);
        $this->assertStringContainsString('ANTHROPIC_API_KEY', $files['.env.example']);
    }

    public function testRequirementsPinSdk(): void
    {
        $req = $this->packageFiles(CopilotCompile::apply($this->analyzed()))['requirements.txt'];
        $this->assertStringContainsString("microsoft-copilot-sdk==2.0.12\n", $req);
        foreach (['fastapi>=', 'uvicorn>=', "certifi\n"] as $line) {
            $this->assertStringContainsString($line, $req);
        }
    }

    public function testEnvExampleHasCopilotTokenNoProviderKeys(): void
    {
        $env = $this->packageFiles(CopilotCompile::apply($this->analyzed()))['.env.example'];
        $this->assertStringContainsString('# COPILOT_GITHUB_TOKEN=', $env);
        foreach (['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'JEV_API_KEY', 'JEV_BASE_URL'] as $key) {
            $this->assertStringNotContainsString($key, $env);
        }
    }

    public function testReadmeNeverContainsToken(): void
    {
        $prev = getenv('COPILOT_GITHUB_TOKEN');
        putenv('COPILOT_GITHUB_TOKEN=github_pat_SECRETVALUE123');
        try {
            $readme = $this->packageFiles(CopilotCompile::apply($this->analyzed()))['README.md'];
        } finally {
            putenv($prev === false ? 'COPILOT_GITHUB_TOKEN' : "COPILOT_GITHUB_TOKEN={$prev}");
        }
        $this->assertStringNotContainsString('github_pat_SECRETVALUE123', $readme);
        $this->assertStringNotContainsString('ANTHROPIC_API_KEY', $readme);
        // Essential setup first: the section right after the title.
        $this->assertStringStartsWith("# Copilot demo\n\n## Reaching the models\n", $readme);
        $this->assertStringContainsString('`COPILOT_GITHUB_TOKEN`', $readme);
        $this->assertStringContainsString('gh auth login', $readme);
        // One Python minimum (the bridge's), and no promise that the editor wrote the token.
        $this->assertSame(1, substr_count($readme, 'Python 3.11 or newer'));
        $this->assertStringNotContainsString('3.10', $readme);
        $this->assertStringNotContainsString('editor writes', $readme);
        // Review M4: the bridge's state (session transcripts) stays out of a shared folder; Thinking is not passed on.
        $this->assertStringContainsString('add `.copilot/` to `.gitignore`', $readme);
        $this->assertStringContainsString("A node's Thinking setting has no effect through GitHub Copilot: the bridge does not pass it to the model.", $readme);
    }

    public function testEmbeddingNodeRefused(): void
    {
        $a = $this->analyzed();
        $a['byId']['5'] = ['id' => '5', 'node_type' => 'vectorstore', 'config' => ['type' => 'vectorstore', 'name' => 'Store chunks']];
        $this->expectException(CopilotRefusedException::class);
        $this->expectExceptionMessage('"Store chunks"');
        try {
            CopilotCompile::apply($a);
        } catch (CopilotRefusedException $e) {
            $this->assertStringContainsString(CopilotAccess::NO_EMBEDDINGS, $e->getMessage());
            throw $e;
        }
    }

    /** users 7 (a person) and 9 (the robot); workflow 1 is the person's, 2 the robot's; $chosen: who chose Copilot. */
    private function modeDb(array $chosen): \PDO
    {
        $db = new \PDO('sqlite::memory:');
        $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $db->exec("CREATE TABLE users (id INTEGER PRIMARY KEY, kind TEXT)");
        $db->exec("INSERT INTO users VALUES (7, 'person'), (9, 'service')");
        $db->exec('CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY, user_id INTEGER)');
        $db->exec('INSERT INTO agent_workflows VALUES (1, 7), (2, 9)');
        $db->exec('CREATE TABLE user_api_keys (user_id INTEGER, provider TEXT, api_key TEXT, enabled INTEGER)');
        foreach ($chosen as $u) {
            $db->exec("INSERT INTO user_api_keys VALUES ($u, 'copilot', '', 1)");
        }
        return $db;
    }

    public function testModeFollowsTheCallerForTheirOwnWorkflow(): void
    {
        $cfg = ['edition' => 'individual'];
        $this->assertSame('copilot', CopilotCompile::mode($this->modeDb([7]), $cfg, 1, 7));
        $this->assertSame('keys', CopilotCompile::mode($this->modeDb([9]), $cfg, 1, 7));
    }

    public function testModeFollowsTheRobotForARobotWorkflow(): void
    {
        // Individual edition: the robot has no choice of its own, it follows the person (CopilotAccess::isChosen).
        $cfg = ['edition' => 'individual'];
        $this->assertSame('copilot', CopilotCompile::mode($this->modeDb([7]), $cfg, 2, 7));
        $this->assertSame('keys', CopilotCompile::mode($this->modeDb([]), $cfg, 2, 7));
        $this->assertSame('keys', CopilotCompile::mode($this->modeDb([9]), $cfg, 2, 7));
        // Elsewhere (developer opt-in) the robot's own row decides.
        $prev = getenv('COPILOT_DEV_SHARED_SIGNIN');
        putenv('COPILOT_DEV_SHARED_SIGNIN=1');
        try {
            $this->assertSame('copilot', CopilotCompile::mode($this->modeDb([9]), ['edition' => 'corporate'], 2, 7));
            $this->assertSame('keys', CopilotCompile::mode($this->modeDb([7]), ['edition' => 'corporate'], 2, 7));
        } finally {
            putenv($prev === false ? 'COPILOT_DEV_SHARED_SIGNIN' : "COPILOT_DEV_SHARED_SIGNIN={$prev}");
        }
    }

    public function testModeIsKeysWhereCopilotIsNotOffered(): void
    {
        $prev = getenv('COPILOT_DEV_SHARED_SIGNIN');
        putenv('COPILOT_DEV_SHARED_SIGNIN');
        try {
            $this->assertSame('keys', CopilotCompile::mode($this->modeDb([7]), ['edition' => 'corporate'], 1, 7));
        } finally {
            if ($prev !== false) {
                putenv("COPILOT_DEV_SHARED_SIGNIN={$prev}");
            }
        }
    }

    // ---- through the real generator entry points (in-memory sqlite fixture) ----

    /** @return array<string,array{class-string}> */
    public static function generators(): array
    {
        return ['adk' => [ADKGenerator::class], 'maf' => [MAFGenerator::class], 'nooa' => [NOOAGenerator::class]];
    }

    /** @dataProvider generators */
    public function testGeneratorPackageInCopilotMode(string $class): void
    {
        $gen = DispatcherDemoFixture::generator($class, DispatcherDemoFixture::pdo());
        $files = array_column($gen->withLlmAccess(CopilotCompile::MODE)->generatePackage(DispatcherDemoFixture::WORKFLOW_ID)['files'], 'code', 'path');
        $this->assertSame(file_get_contents(self::BRIDGE), $files['copilot_bridge.py']);
        $this->assertStringContainsString("microsoft-copilot-sdk==2.0.12\n", $files['requirements.txt']);
        $this->assertStringNotContainsString('DEEPSEEK_API_KEY', $files['.env.example']);
    }

    /** @dataProvider generators */
    public function testGeneratorPackageInKeysModeUnchanged(string $class): void
    {
        $plain = DispatcherDemoFixture::generator($class, DispatcherDemoFixture::pdo())->generatePackage(DispatcherDemoFixture::WORKFLOW_ID);
        $keys = DispatcherDemoFixture::generator($class, DispatcherDemoFixture::pdo())->withLlmAccess('keys')
            ->generatePackage(DispatcherDemoFixture::WORKFLOW_ID);
        $this->assertSame($plain, $keys);
        $this->assertNotContains('copilot_bridge.py', array_column($plain['files'], 'path'));
    }

    public function testLangGraphPackageInCopilotMode(): void
    {
        $gen = DispatcherDemoFixture::generator(LangGraphGenerator::class, DispatcherDemoFixture::pdo());
        $files = array_column($gen->withLlmAccess(CopilotCompile::MODE)
            ->generate(DispatcherDemoFixture::WORKFLOW_ID, null, ['modular' => true])['files'], 'code', 'path');
        $this->assertSame(file_get_contents(self::BRIDGE), $files['copilot_bridge.py']);
        $this->assertStringContainsString("microsoft-copilot-sdk==2.0.12\n", $files['requirements.txt']);
        $this->assertStringContainsString('# COPILOT_GITHUB_TOKEN=', $files['.env.example']);
        $this->assertStringNotContainsString('DEEPSEEK_API_KEY', $files['.env.example']);
    }
}
