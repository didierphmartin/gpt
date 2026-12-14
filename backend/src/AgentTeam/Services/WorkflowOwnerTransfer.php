<?php
declare(strict_types=1);

namespace AgentTeam\Services;

use PDO;
use Quantis\AIPortfolioAssistant\CodeComponent\CodeComponentStore;
use Quantis\AIPortfolioAssistant\Services\PrivateSkillsRefused;
use Quantis\AIPortfolioAssistant\Services\RobotOwnership;
use Quantis\AIPortfolioAssistant\Services\RobotSkillPolicy;

/**
 * Owner -> Robot (one way): the workflow and everything it uses that its owner owns (code components incl. the Start
 * option's, playbooks, agents and their playbooks) are moved to the robot in place, same ids, nothing copied; then
 * its schedule rows. Other users' rows (a public agent, a robot component) are left as they are. The MCP servers it
 * uses that the robot lacks are copied from the caller's (address only, never their keys): connecting them is left.
 */
final class WorkflowOwnerTransfer
{
    public function __construct(private readonly PDO $db, private readonly RobotOwnership $ownership,
        private readonly ?RobotSkillPolicy $skills = null)
    {
    }

    /** The robot uses public skills only (corporate): a workflow binding a private one is not handed over. */
    private function assertPublicSkills(int $workflowId): void
    {
        if ($this->skills !== null && ($private = $this->skills->privateSkills($workflowId)) !== []) {
            throw new PrivateSkillsRefused($private);
        }
    }

    /**
     * A workflow and the workflows it uses as steps (Workflow nodes, at any depth) have one owner: every one it uses
     * must already be the robot's, and it must not be used by another workflow of its current owner.
     */
    private function assertWorkflowNodes(int $robot, int $owner, int $workflowId, string $name): void
    {
        $seen = [$workflowId => true];
        $todo = [$workflowId];
        while ($todo) {
            foreach ($this->workflowNodes('workflow_id = ?', [array_shift($todo)]) as [$node, $uses]) {
                if (isset($seen[$uses])) continue;
                $seen[$uses] = true;
                $row = $this->rows('SELECT user_id, name FROM agent_workflows WHERE id = ?', [$uses])[0] ?? null;
                if ($row === null) continue;   // a missing workflow is the run's error, not the transfer's
                if ((int) $row['user_id'] !== $robot) {
                    throw new WorkflowTransferError('workflow_node', "Workflow \"{$row['name']}\" (used by node \"{$node}\") must belong to the robot "
                        . "before \"{$name}\" can be transferred.", 409);
                }
                $todo[] = $uses;
            }
        }
        if ($owner === $robot) return;
        foreach ($this->workflowNodes('workflow_id IN (SELECT id FROM agent_workflows WHERE user_id = ? AND id <> ?)', [$owner, $workflowId], true)
                 as [$node, $uses, $in]) {
            if ($uses === $workflowId) {
                throw new WorkflowTransferError('workflow_node', "Workflow \"{$name}\" is used by \"{$in}\" (node \"{$node}\"): "
                    . 'transfer that workflow first, or remove the node.', 409);
            }
        }
    }

    /** [node name, the workflow it uses, (with $withName) the name of the workflow it is in] of the Workflow nodes matching $where. */
    private function workflowNodes(string $where, array $args, bool $withName = false): array
    {
        $out = [];
        foreach ($this->rows("SELECT n.config, w.name FROM workflow_nodes n JOIN agent_workflows w ON w.id = n.workflow_id
            WHERE n.node_type = 'workflow' AND n.{$where}", $args) as $r) {
            $cfg = json_decode((string) $r['config'], true);
            $uses = (int) (is_array($cfg) ? ($cfg['workflow_id'] ?? 0) : 0);
            if ($uses > 0) $out[] = [(string) ($cfg['name'] ?? ''), $uses, (string) $r['name']];
        }
        return $out;
    }

    /** @return array{needs_servers: string[], shared_with: array<array{id: int, name: string}>, clashes: array<array{kind: string, name: string}>} */
    public function preview(int $callerId, int $workflowId): array
    {
        [$robot, $owner, $name] = $this->load($callerId, $workflowId);
        $this->assertPublicSkills($workflowId);
        $this->assertWorkflowNodes($robot, $owner, $workflowId, $name);
        $links = $this->links($workflowId);
        if ($owner === $robot) {
            return ['needs_servers' => $this->missingServers($robot, $links['servers']), 'shared_with' => [], 'clashes' => []];
        }
        $plan = $this->plan($owner, $links);
        return ['needs_servers' => $this->missingServers($robot, $links['servers']),
            'shared_with' => $this->sharedWith($owner, $workflowId, $plan),
            'clashes' => $this->clashes($robot, $workflowId, $name, $plan)];
    }

    /**
     * @return array{workflow_id: int, moved: array{components: int[], playbooks: int[], agents: int[], schedules: int[]}, servers: string[]}
     * An already robot-owned workflow only has its schedule rows moved again and its missing servers copied (a repair).
     * servers: the names of the servers copied to the robot.
     */
    public function toRobot(int $callerId, int $workflowId): array
    {
        [$robot, $owner, $name] = $this->load($callerId, $workflowId);
        $this->assertPublicSkills($workflowId);
        $this->assertWorkflowNodes($robot, $owner, $workflowId, $name);
        $moved = ['components' => [], 'playbooks' => [], 'agents' => []];
        if ($owner !== $robot) {
            $moved = $this->plan($owner, $this->links($workflowId));
            $clashes = $this->clashes($robot, $workflowId, $name, $moved);
            if ($clashes !== []) {
                $published = array_filter($clashes, fn($c) => !empty($c['published']));
                $named = array_filter($clashes, fn($c) => empty($c['published']));
                $say = fn(array $cs) => implode(', ', array_map(fn($c) => "{$c['kind']} \"{$c['name']}\"", $cs));
                $parts = array_merge($named === [] ? [] : ["The robot already has {$say($named)}: rename yours first."],
                    array_map(fn($c) => "The playbook \"{$c['name']}\" is published to the robot: unpublish it first.", array_values($published)));
                throw new WorkflowTransferError('clash', implode(' ', $parts), 409, $clashes);
            }
            $this->db->beginTransaction();
            try {
                (new ActiveWorkflowService($this->db))->deactivate($owner, $workflowId);
                $this->db->prepare('UPDATE agent_workflows SET user_id = ? WHERE id = ? AND user_id = ?')->execute([$robot, $workflowId, $owner]);
                foreach (['components' => 'code_components', 'playbooks' => 'playbooks', 'agents' => 'agents'] as $kind => $table) {
                    if ($moved[$kind] !== []) {
                        $this->db->prepare("UPDATE $table SET user_id = ? WHERE user_id = ? AND id IN (" . $this->marks($moved[$kind]) . ')')
                            ->execute([$robot, $owner, ...$moved[$kind]]);
                    }
                }
                $this->db->commit();
            } catch (\Throwable $e) {
                $this->db->rollBack();
                throw $e;
            }
        }
        // scheduled_workflows is MyISAM: outside the transaction, and re-run on a robot workflow to repair it.
        $schedules = array_map('intval', $this->column('SELECT id FROM scheduled_workflows WHERE workflow_id = ? AND user_id <> ? ORDER BY id',
            [$workflowId, $robot]));
        if ($schedules !== []) {
            $this->db->prepare('UPDATE scheduled_workflows SET user_id = ? WHERE id IN (' . $this->marks($schedules) . ')')
                ->execute([$robot, ...$schedules]);
        }
        return ['workflow_id' => $workflowId, 'moved' => $moved + ['schedules' => $schedules],
            'servers' => $this->copyServers($callerId, $robot, $this->links($workflowId)['servers'])];
    }

    /**
     * The servers the robot lacks, copied from the caller's enabled rows of the same name (by slug, as code nodes resolve
     * them): name, URL, description, transport, mock flag -- never the headers, which carry the caller's own keys. One the
     * caller has no row for stays missing. @return string[] the names copied, sorted.
     */
    private function copyServers(int $callerId, int $robot, array $names): array
    {
        $missing = array_flip(array_map(fn($n) => CodeNodeEmit::slug($n), $this->missingServers($robot, $names)));
        if ($missing === []) {
            return [];
        }
        $copied = [];
        $add = $this->db->prepare('INSERT INTO mcp_servers (user_id, name, url, description, transport, is_mock) VALUES (?, ?, ?, ?, ?, ?)');
        foreach ($this->rows('SELECT name, url, description, transport, is_mock FROM mcp_servers WHERE user_id = ? AND enabled = 1 ORDER BY id',
            [(string) $callerId]) as $s) {
            $slug = CodeNodeEmit::slug((string) $s['name']);
            if (isset($missing[$slug])) {
                unset($missing[$slug]);   // one copy per server
                $add->execute([(string) $robot, $s['name'], $s['url'], (string) ($s['description'] ?? ''), $s['transport'] ?: 'http',
                    (int) $s['is_mock']]);
                $copied[] = (string) $s['name'];
            }
        }
        sort($copied);
        return $copied;
    }

    /** [robot id, owner id, workflow name]: the caller may use the robot and owns the workflow, or the robot does. */
    private function load(int $callerId, int $workflowId): array
    {
        $robot = $this->ownership->robotFor($callerId)
            ?? throw new WorkflowTransferError('forbidden', "Your role can't use the robot", 403);
        $st = $this->db->prepare('SELECT user_id, name FROM agent_workflows WHERE id = ?');
        $st->execute([$workflowId]);
        $row = $st->fetch(PDO::FETCH_ASSOC);
        if (!$row || !in_array((int) $row['user_id'], [$callerId, $robot], true)) {
            throw new WorkflowTransferError('not_found', "Workflow #{$workflowId} not found", 404);
        }
        return [$robot, (int) $row['user_id'], (string) $row['name']];
    }

    /** What the workflow's nodes and schedule rows link to, whoever owns it: {components, playbooks, agents, servers}. */
    private function links(int $workflowId): array
    {
        $components = $playbooks = $agents = $servers = [];
        foreach ($this->rows('SELECT * FROM workflow_nodes WHERE workflow_id = ?', [$workflowId]) as $n) {
            $cfg = json_decode((string) $n['config'], true);
            $cfg = is_array($cfg) ? $cfg : [];
            if (CodeComponentStore::isCodeNode($n['node_type'] ?? null, $cfg)) {
                if (!empty($cfg['code_component_id'])) {
                    $components[] = (int) $cfg['code_component_id'];
                } elseif (is_array($cfg['mcp_servers'] ?? null)) {
                    array_push($servers, ...$cfg['mcp_servers']);   // an inline code node ticks its own
                }
            }
            if (($option = StartOptionGraph::optionId(['node_type' => $n['node_type'] ?? '', 'config' => $cfg])) !== null) {
                $components[] = $option;
            }
            if (($n['node_type'] ?? '') === 'playbook' && !empty($cfg['playbook_id'])) {
                $playbooks[] = (int) $cfg['playbook_id'];
            }
            if (!empty($n['agent_id'])) {
                $agents[] = (int) $n['agent_id'];
            }
        }
        foreach ($this->column('SELECT trigger_component_id FROM scheduled_workflows WHERE workflow_id = ? AND trigger_component_id IS NOT NULL',
            [$workflowId]) as $id) {
            $components[] = (int) $id;
        }
        $components = array_values(array_unique($components));
        if ($components !== []) {
            foreach ($this->column('SELECT mcp_servers FROM code_components WHERE id IN (' . $this->marks($components) . ')', $components) as $json) {
                array_push($servers, ...(json_decode((string) $json, true) ?: []));
            }
        }
        return ['components' => $components, 'playbooks' => array_values(array_unique($playbooks)),
            'agents' => array_values(array_unique($agents)), 'servers' => $servers];
    }

    /** The owner's rows among the links, ids sorted: what moves. A moved agent's playbook moves with it. */
    private function plan(int $owner, array $links): array
    {
        $agents = $this->owned('agents', $owner, $links['agents']);
        $playbooks = $links['playbooks'];
        if ($agents !== []) {
            foreach ($this->column('SELECT playbook_id FROM agents WHERE playbook_id IS NOT NULL AND id IN (' . $this->marks($agents) . ')', $agents) as $id) {
                $playbooks[] = (int) $id;
            }
        }
        return ['components' => $this->owned('code_components', $owner, $links['components']),
            'playbooks' => $this->owned('playbooks', $owner, array_values(array_unique($playbooks))), 'agents' => $agents];
    }

    private function owned(string $table, int $owner, array $ids): array
    {
        if ($ids === []) {
            return [];
        }
        return array_map('intval', $this->column("SELECT id FROM $table WHERE user_id = ? AND id IN (" . $this->marks($ids) . ') ORDER BY id',
            [$owner, ...$ids]));
    }

    /** The robot's rows with the unique key (per owner) of one being moved: [{kind, name}]. */
    private function clashes(int $robot, int $workflowId, string $name, array $plan): array
    {
        $clashes = [];
        if ($this->column('SELECT 1 FROM agent_workflows WHERE user_id = ? AND name = ? AND id <> ?', [$robot, $name, $workflowId]) !== []) {
            $clashes[] = ['kind' => 'workflow', 'name' => $name];
        }
        foreach ([['component', 'code_components', 'name', 'components'], ['playbook', 'playbooks', 'pkey', 'playbooks'],
                  ['agent', 'agents', 'name', 'agents']] as [$kind, $table, $key, $planKey]) {
            if ($plan[$planKey] === []) {
                continue;
            }
            $ids = $plan[$planKey];
            // a robot playbook with a source_id is a published copy (the ServiceNow bridge's): unpublished, not renamed
            $published = $kind === 'playbook' ? 'r.source_id IS NOT NULL' : '0';
            foreach ($this->rows("SELECT m.$key AS name, $published AS published FROM $table m JOIN $table r ON r.$key = m.$key AND r.user_id = ?
                WHERE m.id IN (" . $this->marks($ids) . ") ORDER BY m.$key", [$robot, ...$ids]) as $r) {
                $clashes[] = ['kind' => $kind, 'name' => (string) $r['name']] + ((bool) $r['published'] ? ['published' => true] : []);
            }
        }
        return $clashes;
    }

    /** The owner's other workflows linking a moved item: they keep working, on the robot's rows. */
    private function sharedWith(int $owner, int $workflowId, array $plan): array
    {
        $shared = [];
        foreach ($this->rows('SELECT id, name FROM agent_workflows WHERE user_id = ? AND id <> ? ORDER BY name, id', [$owner, $workflowId]) as $w) {
            $links = $this->links((int) $w['id']);
            foreach (['components', 'playbooks', 'agents'] as $kind) {
                if (array_intersect($links[$kind], $plan[$kind]) !== []) {
                    $shared[] = ['id' => (int) $w['id'], 'name' => (string) $w['name']];
                    break;
                }
            }
        }
        return $shared;
    }

    /** The servers (by name, sorted) the robot has no enabled row for, as code nodes resolve them: by slug, its own or shared. */
    private function missingServers(int $robotId, array $names): array
    {
        $st = $this->db->prepare('SELECT name FROM mcp_servers WHERE enabled = 1 AND (user_id IS NULL OR user_id = ?)');
        $st->execute([(string) $robotId]);
        $have = array_flip(array_map(fn($n) => CodeNodeEmit::slug((string) $n), $st->fetchAll(PDO::FETCH_COLUMN)));
        $missing = array_values(array_unique(array_filter($names, fn($n) => !isset($have[CodeNodeEmit::slug($n)]))));
        sort($missing);
        return $missing;
    }

    private function marks(array $ids): string
    {
        return implode(', ', array_fill(0, count($ids), '?'));
    }

    private function column(string $sql, array $args): array
    {
        $st = $this->db->prepare($sql);
        $st->execute($args);
        return $st->fetchAll(PDO::FETCH_COLUMN);
    }

    private function rows(string $sql, array $args): array
    {
        $st = $this->db->prepare($sql);
        $st->execute($args);
        return $st->fetchAll(PDO::FETCH_ASSOC);
    }
}
