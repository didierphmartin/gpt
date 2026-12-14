<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Services\WorkflowGraphRepository;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Tests\Unit\Support\DispatcherDemoFixture;

/** getGraph (runners, compilers) expands a Workflow node; getGraphForFrontend (the editor) does not. */
final class WorkflowGraphRepositoryWorkflowNodeTest extends TestCase
{
    /** A(60): Start → W(B) → Out;  B(50): Start → b1 → Out. Both owned by user 3. */
    private static function db(): \PDO
    {
        $db = DispatcherDemoFixture::pdo();
        $db->exec("INSERT INTO agent_workflows (id, user_id, name, steps) VALUES (50, 3, 'B', '[]'), (60, 3, 'A', '[]')");
        $node = $db->prepare('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, ?, ?, ?)');
        foreach ([[501, 50, 'start', 'Start'], [502, 50, 'agent', 'b1'], [503, 50, 'output', 'Out'],
                     [601, 60, 'start', 'Start'], [603, 60, 'output', 'Out']] as [$id, $wf, $type, $name]) {
            $node->execute([$id, $wf, $type, json_encode(['type' => $type, 'name' => $name])]);
        }
        $node->execute([602, 60, 'workflow', json_encode(['type' => 'workflow', 'name' => 'W', 'workflow_id' => 50])]);
        $edge = $db->prepare('INSERT INTO workflow_edges (id, workflow_id, from_node_id, to_node_id) VALUES (?, ?, ?, ?)');
        foreach ([[5001, 50, 501, 502], [5002, 50, 502, 503], [6001, 60, 601, 602], [6002, 60, 602, 603]] as $e) {
            $edge->execute($e);
        }
        return $db;
    }

    public function testGetGraphExpandsAWorkflowNode(): void
    {
        $g = (new WorkflowGraphRepository(self::db()))->getGraph(60);
        $types = array_column($g['nodes'], 'node_type');
        self::assertNotContains('workflow', $types);
        $b1 = array_values(array_filter($g['nodes'], fn($n) => ($n['config']['name'] ?? '') === 'b1'));
        self::assertCount(1, $b1);
        self::assertSame(['W'], $b1[0]['config']['path']);
        self::assertSame(602, $b1[0]['config']['host_id']);
        self::assertCount(2, array_filter($g['nodes'], fn($n) => $n['node_type'] === 'passthrough'));
    }

    public function testGetGraphForFrontendDoesNotExpand(): void
    {
        $g = (new WorkflowGraphRepository(self::db()))->getGraphForFrontend(60);
        self::assertSame(['start', 'workflow', 'output'], array_column($g['nodes'], 'type'));
    }
}
