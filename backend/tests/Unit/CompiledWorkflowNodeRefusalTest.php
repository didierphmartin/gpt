<?php
declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Services\ADKGenerator;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\LangGraphGenerator;
use AgentTeam\Services\MAFGenerator;
use AgentTeam\Services\NOOAGenerator;
use AgentTeam\Services\WorkflowGraphAnalyzer as A;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowNodeGraph;
use AgentTeam\Services\WorkflowRepository;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Tests\Unit\Support\DispatcherDemoFixture;

/** Until each target compiles Workflow nodes (plans 3 and 4), it names the node and says where it runs. NOOA compiles them
 *  (NooaWorkflowNodeTest); it still refuses the rest. */
final class CompiledWorkflowNodeRefusalTest extends TestCase
{
    private const MESSAGE = 'This workflow uses workflow "B" (node "W"). %s programs cannot run Workflow nodes yet: '
        . 'run it in the editor or on the server.';

    /** @return array<string,array{string}> */
    public static function targets(): array
    {
        return ['langgraph' => ['LangGraph'], 'adk' => ['Google ADK'], 'maf' => ['Microsoft Agent Framework'],
            'nooa' => ['NVIDIA OO Agents']];
    }

    /** @dataProvider targets */
    public function testAnExpandedGraphIsRefusedWithTheNodeNamed(string $target): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']],
            [[1, 2], [2, 4]]);
        $graph = WorkflowNodeGraph::expand($a, ['id' => 1, 'name' => 'A', 'user_id' => 7],
            WorkflowNodeGraphTest::loader([WorkflowNodeGraphTest::simpleB()]));
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage(sprintf(self::MESSAGE, $target));
        A::refuseWorkflowNodes($graph, $target);
    }

    /** A twin's documentation steps (lowered to twin-pause) are done by a person: every target refuses, naming them. */
    public function testDocumentationStepsAreRefusedByName(): void
    {
        $g = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'twin-pause', 'Review'], [3, 'code', 'Load'],
            [4, 'twin-pause', 'Sign off'], [5, 'output', 'Out']], [[1, 2], [2, 3], [3, 4], [4, 5]]);
        foreach (self::targets() as [$target]) {
            try {
                A::refuseWorkflowNodes($g, $target);
                self::fail("{$target} accepted a documentation step");
            } catch (\RuntimeException $e) {
                self::assertSame('Not automated yet: Review, Sign off', $e->getMessage());
            }
        }
    }

    /** A checked (optional) skill has no compiled form: every target refuses, naming the node and its skills. */
    public function testCheckedSkillsAreRefusedByName(): void
    {
        $g = WorkflowNodeGraphTest::g([[1, 'start', 'Start'],
            [2, 'agent', 'Writer', ['skills' => [['dir_name' => 'html', 'order' => 1], ['dir_name' => 'pdf', 'order' => null], ['dir_name' => 'docx', 'order' => null]]]],
            [3, 'agent', 'Plain', ['skills' => [['dir_name' => 'html', 'order' => 1]]]], [4, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4]]);
        foreach (self::targets() as [$target]) {
            try {
                A::refuseWorkflowNodes($g, $target);
                self::fail("{$target} accepted a checked skill");
            } catch (\RuntimeException $e) {
                self::assertSame('Optional (checked) skills are not compiled yet: Writer (pdf, docx). '
                    . 'Give them a step number to run them in order, or run the workflow in the editor.', $e->getMessage());
            }
        }
    }

    /** A twin link tagged File or Trigger: no target reads the tags yet, so each refuses, naming the links. */
    public function testFileAndTriggerLinksAreRefusedByName(): void
    {
        $g = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'code', 'Load'], [3, 'code', 'Store'], [4, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4]]);
        $g['edges'][0]['meta'] = ['tag' => 'data'];
        $g['edges'][1]['meta'] = ['tag' => 'file'];
        $g['edges'][2]['meta'] = '{"tag":"trigger"}';   // a row as stored: JSON text
        foreach (self::targets() as [$target]) {
            try {
                A::refuseWorkflowNodes($g, $target);
                self::fail("{$target} accepted a tagged link");
            } catch (\RuntimeException $e) {
                self::assertSame('Link tags are not compiled yet: Load → Store (file), Store → Out (trigger)', $e->getMessage());
            }
        }
        $g['edges'][1]['meta'] = $g['edges'][2]['meta'] = ['tag' => 'data'];
        A::refuseWorkflowNodes($g, 'LangGraph');   // Data links pass whole: they compile
    }

    public function testAGraphWithoutWorkflowNodesPasses(): void
    {
        A::refuseWorkflowNodes(WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'output', 'Out']], [[1, 2]]), 'LangGraph');
        $this->addToAssertionCount(1);
    }

    /** The demo workflow (44) with a Workflow node using B(50) on a branch Start → W → Output. */
    private static function db(): \PDO
    {
        $db = DispatcherDemoFixture::pdo();
        $wf = DispatcherDemoFixture::WORKFLOW_ID;
        $db->exec("INSERT INTO agent_workflows (id, user_id, name, steps) VALUES (50, 3, 'B', '[]')");
        $node = $db->prepare('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, ?, ?, ?)');
        foreach ([[501, 50, 'start', 'Start'], [503, 50, 'output', 'Out']] as [$id, $w, $type, $name]) {
            $node->execute([$id, $w, $type, json_encode(['type' => $type, 'name' => $name])]);
        }
        $node->execute([502, 50, 'agent', json_encode(['type' => 'agent', 'name' => 'b1', 'agent_name' => 'b1', 'instructions' => 'x'])]);
        $node->execute([900, $wf, 'workflow', json_encode(['type' => 'workflow', 'name' => 'W', 'workflow_id' => 50])]);
        $start = (int) $db->query("SELECT id FROM workflow_nodes WHERE workflow_id = {$wf} AND node_type = 'start'")->fetchColumn();
        $out = (int) $db->query("SELECT id FROM workflow_nodes WHERE workflow_id = {$wf} AND node_type = 'output' LIMIT 1")->fetchColumn();
        $edge = $db->prepare('INSERT INTO workflow_edges (workflow_id, from_node_id, to_node_id) VALUES (?, ?, ?)');
        foreach ([[50, 501, 502], [50, 502, 503], [$wf, $start, 900], [$wf, 900, $out]] as $e) {
            $edge->execute($e);
        }
        return $db;
    }

    /** The targets that do not compile Workflow nodes yet (LangGraphWorkflowNodeTest, MafWorkflowNodeTest, NOOA).
     *  @return array<string,array{string}> */
    public static function refusingTargets(): array
    {
        return array_diff_key(self::targets(), ['langgraph' => true, 'maf' => true, 'nooa' => true]);
    }

    /** @dataProvider refusingTargets */
    public function testEachGeneratorRefuses(string $target): void
    {
        if ($target === 'Google ADK') {   // compiles them (ADKWorkflowNodes; AdkWorkflowNodeTest runs the programs)
            self::generate($target, self::db());
            $this->addToAssertionCount(1);
            return;
        }
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage(sprintf(self::MESSAGE, $target));
        self::generate($target, self::db());
    }

    /** @dataProvider targets */
    public function testEachGeneratorRefusesATaggedLink(string $target): void
    {
        $db = DispatcherDemoFixture::pdo();
        $wf = DispatcherDemoFixture::WORKFLOW_ID;
        $e = $db->query("SELECT id, from_node_id, to_node_id FROM workflow_edges WHERE workflow_id = {$wf} ORDER BY id LIMIT 1")
            ->fetch(\PDO::FETCH_ASSOC);
        $db->exec("UPDATE workflow_edges SET meta = '{\"tag\":\"trigger\"}' WHERE id = {$e['id']}");
        $name = function (int $id) use ($db): string {
            $cfg = json_decode((string) $db->query("SELECT config FROM workflow_nodes WHERE id = {$id}")->fetchColumn(), true) ?: [];
            return trim((string) ($cfg['name'] ?? $cfg['agent_name'] ?? '')) ?: "node {$id}";
        };
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage("Link tags are not compiled yet: {$name((int) $e['from_node_id'])} → {$name((int) $e['to_node_id'])} (trigger)");
        self::generate($target, $db);
    }

    private static function generate(string $target, \PDO $db): void
    {
        $wf = DispatcherDemoFixture::WORKFLOW_ID;
        if ($target === 'LangGraph') {
            (new LangGraphGenerator($db, new WorkflowRepository($db), new WorkflowGraphRepository($db), new AgentRepository($db),
                sys_get_temp_dir() . '/no-skills', null))->generate($wf, '3');
        } else {
            $class = ['Google ADK' => ADKGenerator::class, 'Microsoft Agent Framework' => MAFGenerator::class,
                'NVIDIA OO Agents' => NOOAGenerator::class][$target];
            DispatcherDemoFixture::generator($class, $db, sys_get_temp_dir() . '/no-skills')->generate($wf, '3');
        }
    }
}
