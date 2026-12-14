<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Models\Workflow;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowRepository;
use PHPUnit\Framework\TestCase;

/** A twin is a workflow with kind='twin'; its links carry label metadata in edges.meta. */
final class DigitalTwinStorageTest extends TestCase
{
    public function test_kind_defaults_to_workflow_and_accepts_twin(): void
    {
        $this->assertSame('twin', (new Workflow(['kind' => 'twin']))->getKind());
        $this->assertSame('workflow', (new Workflow([]))->getKind());
        $this->assertSame('workflow', (new Workflow(['kind' => 'bogus']))->getKind());
        $this->assertSame('twin', (new Workflow(['kind' => 'twin']))->toArray()['kind']);
    }

    public function test_edge_meta_round_trips(): void
    {
        $row = ['id' => 7, 'from_node_id' => 1, 'to_node_id' => 2, 'from_port' => 'output_1',
            'to_port' => 'input_1', 'condition_expr' => null,
            'meta' => '{"tag":"file","detail":"a.csv","transport":{"name":"MFT","note":"","driver":null}}'];
        $e = WorkflowGraphRepository::edgeForFrontend($row);
        $this->assertSame('file', $e['meta']['tag']);
        $this->assertSame('MFT', $e['meta']['transport']['name']);

        $row['meta'] = null;
        $this->assertNull(WorkflowGraphRepository::edgeForFrontend($row)['meta']);
        unset($row['meta']);
        $this->assertNull(WorkflowGraphRepository::edgeForFrontend($row)['meta']);
    }

    private static function db(): \PDO
    {
        $db = new \PDO('sqlite::memory:');
        $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $db->exec("CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, workspace_id INTEGER,
            name TEXT, description TEXT, steps TEXT, triggers TEXT, variables TEXT, enabled INTEGER DEFAULT 1,
            created_at TEXT, updated_at TEXT, output_storage_enabled INTEGER DEFAULT 0, output_folder TEXT,
            orchestration TEXT DEFAULT 'workflow', kind TEXT NOT NULL DEFAULT 'workflow',
            mlflow_tracing INTEGER DEFAULT 0, debug_mode INTEGER DEFAULT 0)");
        $db->exec('CREATE TABLE workflow_nodes (id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER, node_type TEXT,
            agent_id INTEGER, config TEXT, pos_x INTEGER DEFAULT 0, pos_y INTEGER DEFAULT 0, drawflow_node_id TEXT, created_at TEXT)');
        $db->exec("CREATE TABLE workflow_edges (id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER, from_node_id INTEGER,
            to_node_id INTEGER, from_port TEXT DEFAULT 'output_1', to_port TEXT DEFAULT 'input_1',
            condition_expr TEXT, meta TEXT, created_at TEXT)");
        $db->exec('CREATE TABLE scheduled_workflows (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, workflow_id INTEGER, input_prompt TEXT, scheduled_time TEXT, status TEXT, repeat_type TEXT, repeat_interval TEXT, cron TEXT, event_trigger TEXT, trigger_component_id INTEGER, next_run TEXT)');
        return $db;
    }

    public function test_duplicate_keeps_kind_and_edge_meta(): void
    {
        $db = self::db();
        $db->exec("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (1, 3, 'T', '[]', 'twin')");
        $db->exec("INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (11, 1, 'start', '{}'), (12, 1, 'output', '{}')");
        $meta = '{"tag":"file","detail":"a.csv","transport":{"name":"MFT","note":"","driver":null}}';
        $db->prepare('INSERT INTO workflow_edges (workflow_id, from_node_id, to_node_id, meta) VALUES (1, 11, 12, ?)')->execute([$meta]);

        $copy = (new WorkflowRepository($db))->duplicate(1, 3, 'T2');

        $this->assertSame('twin', $copy->getKind());
        $this->assertSame($meta, $db->query('SELECT meta FROM workflow_edges WHERE workflow_id = ' . $copy->getId())->fetchColumn());
    }

    public function test_update_keeps_stored_twin_kind(): void
    {
        $db = self::db();
        $db->exec("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (1, 3, 'T', '[]', 'twin')");
        $repo = new WorkflowRepository($db);

        // An editor save that omits kind: the controller loads the stored workflow and sets only what the payload names.
        $w = $repo->findById(1);
        $w->setName('Renamed');
        $repo->update($w);

        $this->assertSame('twin', $repo->findById(1)->getKind());
        $this->assertSame('Renamed', $repo->findById(1)->getName());
    }

    public function test_find_by_user_filters_by_kind(): void
    {
        $db = self::db();
        $db->exec("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES
            (1, 3, 'W', '[]', 'workflow'), (2, 3, 'T', '[]', 'twin'), (3, 4, 'Other', '[]', 'twin')");
        $repo = new WorkflowRepository($db);

        $ids = static fn(array $ws): array => array_map(static fn($w) => $w->getId(), $ws);
        $this->assertSame([2], $ids($repo->findByUser(3, false, null, 'twin')));
        $this->assertSame([1], $ids($repo->findByUser(3)));
        $this->assertSame([2, 1], $ids($repo->findByUser(3, false, null, null)));
    }
}
