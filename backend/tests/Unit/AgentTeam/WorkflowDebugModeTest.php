<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit\AgentTeam;

use AgentTeam\Models\Workflow;
use AgentTeam\Services\WorkflowRepository;
use PDO;
use PHPUnit\Framework\TestCase;

/** Debug mode is a workflow setting, off by default, stored like mlflow_tracing. */
final class WorkflowDebugModeTest extends TestCase
{
    private PDO $db;
    private WorkflowRepository $repo;

    protected function setUp(): void
    {
        $this->db = new PDO('sqlite::memory:');
        $this->db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $this->db->exec("CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, workspace_id INTEGER,
            name TEXT, description TEXT, steps TEXT, triggers TEXT, variables TEXT, enabled INTEGER DEFAULT 1,
            output_storage_enabled INTEGER DEFAULT 0, output_folder TEXT, orchestration TEXT DEFAULT 'workflow',
            mlflow_tracing INTEGER DEFAULT 0, debug_mode INTEGER NOT NULL DEFAULT 0, automation_id INTEGER, kind TEXT NOT NULL DEFAULT 'workflow',
            created_at TEXT, updated_at TEXT)");
        $this->repo = new WorkflowRepository($this->db);
    }

    public function testOffByDefault(): void
    {
        $w = new Workflow(['name' => 'x']);
        $this->assertFalse($w->isDebugMode());
        $this->assertFalse($w->toArray()['debug_mode']);
    }

    public function testRoundTripThroughArray(): void
    {
        $w = new Workflow(['name' => 'x', 'debug_mode' => 1]);
        $this->assertTrue($w->isDebugMode());
        $this->assertTrue($w->toArray()['debug_mode']);
        $this->assertTrue((new Workflow($w->toArray()))->isDebugMode());
    }

    public function testRepositoryCreateAndUpdate(): void
    {
        $w = (new Workflow())->setUserId(1)->setName('wf')->setDebugMode(true);
        $saved = $this->repo->create($w);
        $this->assertTrue($saved->isDebugMode());
        $this->assertTrue($this->repo->findById($saved->getId())->isDebugMode());

        $saved->setDebugMode(false);
        $this->assertFalse($this->repo->update($saved)->isDebugMode());
        $this->assertSame(0, (int) $this->db->query('SELECT debug_mode FROM agent_workflows')->fetchColumn());
    }
}
