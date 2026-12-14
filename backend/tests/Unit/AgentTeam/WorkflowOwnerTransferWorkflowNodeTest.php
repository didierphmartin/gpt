<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit\AgentTeam;

use AgentTeam\Services\WorkflowOwnerTransfer;
use AgentTeam\Services\WorkflowTransferError;
use PDO;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Services\RobotAccount;
use Quantis\AIPortfolioAssistant\Services\RobotOwnership;

/** A workflow and the workflows it uses as steps keep one owner across a transfer to the robot (spec: Robot). */
final class WorkflowOwnerTransferWorkflowNodeTest extends TestCase
{
    private const WF = RobotSchema::WF;       // 'Mail to PDF', owned by user 2
    private const OWNER = RobotSchema::OWNER;

    private PDO $db;
    private int $robot;

    protected function setUp(): void
    {
        $this->db = new PDO('sqlite::memory:');
        RobotSchema::create($this->db);
        RobotSchema::agentsAndPlaybooks($this->db);
        $this->robot = RobotAccount::ensure($this->db);
    }

    private function transfer(): WorkflowOwnerTransfer
    {
        return new WorkflowOwnerTransfer($this->db, new RobotOwnership($this->db, ['edition' => 'corporate']));
    }

    private function workflow(int $id, int $owner, string $name): void
    {
        $this->db->prepare('INSERT INTO agent_workflows (id, user_id, name) VALUES (?, ?, ?)')->execute([$id, $owner, $name]);
    }

    /** A Workflow node named $node in $in, using $uses. */
    private function uses(int $in, int $uses, string $node): void
    {
        $this->db->prepare('INSERT INTO workflow_nodes (workflow_id, node_type, config) VALUES (?, ?, ?)')
            ->execute([$in, 'workflow', json_encode(['type' => 'workflow', 'name' => $node, 'workflow_id' => $uses])]);
    }

    private function error(callable $fn): WorkflowTransferError
    {
        try { $fn(); } catch (WorkflowTransferError $e) { return $e; }
        $this->fail('expected WorkflowTransferError');
    }

    public function testTransferRefusedWhileBIsTheUsers(): void
    {
        $this->workflow(80, self::OWNER, 'Summarize');
        $this->uses(self::WF, 80, 'Use summary');
        foreach (['preview', 'toRobot'] as $call) {
            $e = $this->error(fn() => $this->transfer()->$call(self::OWNER, self::WF));
            self::assertSame('workflow_node', $e->kind);
            self::assertSame(409, $e->status);
            self::assertSame('Workflow "Summarize" (used by node "Use summary") must belong to the robot before "Mail to PDF" can be transferred.',
                $e->getMessage());
        }
        self::assertSame(self::OWNER, (int) $this->db->query('SELECT user_id FROM agent_workflows WHERE id = ' . self::WF)->fetchColumn());
    }

    public function testANestedUserWorkflowIsFoundToo(): void
    {
        $this->workflow(80, $this->robot, 'Summarize');
        $this->workflow(81, self::OWNER, 'Inner');
        $this->uses(self::WF, 80, 'Use summary');
        $this->uses(80, 81, 'Use inner');
        $e = $this->error(fn() => $this->transfer()->toRobot(self::OWNER, self::WF));
        self::assertSame('Workflow "Inner" (used by node "Use inner") must belong to the robot before "Mail to PDF" can be transferred.',
            $e->getMessage());
    }

    public function testTransferAllowedWhenBIsTheRobots(): void
    {
        $this->workflow(80, $this->robot, 'Summarize');
        $this->uses(self::WF, 80, 'Use summary');
        $this->transfer()->toRobot(self::OWNER, self::WF);
        self::assertSame($this->robot, (int) $this->db->query('SELECT user_id FROM agent_workflows WHERE id = ' . self::WF)->fetchColumn());
    }

    public function testTransferOfBRefusedWhileTheUsersAUsesIt(): void
    {
        $this->workflow(82, self::OWNER, 'Weekly report');
        $this->uses(82, self::WF, 'Use mail');
        $e = $this->error(fn() => $this->transfer()->toRobot(self::OWNER, self::WF));
        self::assertSame('workflow_node', $e->kind);
        self::assertSame('Workflow "Mail to PDF" is used by "Weekly report" (node "Use mail"): transfer that workflow first, or remove the node.',
            $e->getMessage());
    }
}
