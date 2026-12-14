<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Models\Workflow;
use AgentTeam\Services\WorkflowGraphRepository;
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
}
