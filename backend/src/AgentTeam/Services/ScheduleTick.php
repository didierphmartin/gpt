<?php
declare(strict_types=1);

namespace AgentTeam\Services;

use Quantis\AIPortfolioAssistant\Services\RobotSkillPolicy;

/**
 * One scheduler tick: run every due schedule once, or, for a run that did work after a code node
 * (drain), again at once until it reports nothing to do, at most MAX_RUNS_PER_TICK times.
 * Shared by SchedulerController (HTTP) and scheduler/run-scheduled-workflows.php (cron CLI).
 */
final class ScheduleTick
{
    public const MAX_RUNS_PER_TICK = 20;

    /** @var callable(array): array */
    private $runSchedule;
    /** @var callable(string): void */
    private $log;

    public function __construct(private ScheduledWorkflowService $schedules, callable $runSchedule, ?callable $log = null)
    {
        $this->runSchedule = $runSchedule;
        $this->log = $log ?? static fn(string $line) => null;
    }

    /** $workflowIds: run only these workflows' due rows (the active schedule-mode ones); null runs every due row. */
    public function run(?array $workflowIds = null): array
    {
        $due = $this->schedules->getDueSchedules($workflowIds);
        $results = ['timestamp' => date('Y-m-d H:i:s'), 'due_count' => count($due),
            'executed' => [], 'failed' => [], 'quiet_count' => 0];
        ($this->log)('Found ' . count($due) . ' due schedule(s)');

        foreach ($due as $schedule) {
            $id = (int) $schedule['id'];
            if (!$this->schedules->claim($id)) {
                continue;   // another tick took it
            }
            try {
                $r = self::drain(fn() => ($this->runSchedule)($schedule), fn() => $this->schedules->touchRunning($id));
                $results['quiet_count'] += $r['quiet_count'];
                foreach ($r['execution_ids'] as $executionId) {
                    $results['executed'][] = ['schedule_id' => $id, 'workflow_id' => (int) $schedule['workflow_id'],
                        'workflow_name' => $schedule['workflow_name'] ?? null, 'execution_id' => $executionId];
                }
                $this->schedules->markCompleted($id);
                ($this->log)("✓ Schedule #{$id}: {$r['runs']} run(s)");
            } catch (\Throwable $e) {
                $this->schedules->markFailed($id, $e->getMessage());
                $results['failed'][] = ['schedule_id' => $id, 'workflow_id' => (int) $schedule['workflow_id'],
                    'workflow_name' => $schedule['workflow_name'] ?? 'Unknown', 'error' => $e->getMessage()];
                ($this->log)("✗ Schedule #{$id} failed: " . $e->getMessage());
                error_log("Scheduled workflow failed: Schedule #{$id}, Workflow #{$schedule['workflow_id']}: " . $e->getMessage());
            }
        }

        $results['executed_count'] = count($results['executed']);
        $results['failed_count'] = count($results['failed']);
        return $results;
    }

    /**
     * Run once, or, for a run that did work after a code node (drain), again at once until it reports nothing to do,
     * at most MAX_RUNS_PER_TICK times. Shared by the tick and bin/run-schedule.php (an event's runs).
     */
    public static function drain(callable $runOnce, ?callable $touch = null): array
    {
        $runs = 0;
        $quietCount = 0;
        $executionIds = [];
        do {
            if ($touch !== null) {
                $touch();   // a long drain stays claimed
            }
            $result = $runOnce();
            $runs++;
            if (empty($result['success'])) {
                throw new \RuntimeException($result['error'] ?? 'Workflow execution failed');
            }
            $quiet = !empty($result['quiet']);
            if ($quiet) {
                $quietCount++;
            } else {
                $executionIds[] = $result['execution_id'] ?? null;
            }
            // Drain only when a code node ran and the run found work.
        } while (!$quiet && !empty($result['drain']) && $runs < self::MAX_RUNS_PER_TICK);
        return ['runs' => $runs, 'quiet_count' => $quietCount, 'execution_ids' => $executionIds];
    }

    /** The runSchedule callable with one pair of runners for every schedule. */
    public static function workflowRunner(WorkflowRepository $workflows, $graphRepository,
                                          GraphWorkflowRunner $graphRunner, WorkflowRunner $linearRunner,
                                          ?RobotSkillPolicy $skills = null): callable
    {
        return self::workflowRunnerPerUser($workflows, $graphRepository,
            static fn(int $userId): array => [$graphRunner, $linearRunner], $skills);
    }

    /**
     * The runSchedule callable both entry points use: load the workflow and run it once, with the runners
     * $runnersFor gives for the schedule's user (owner or robot): their GitHub Copilot choice decides where
     * the model calls go.
     *
     * @param \Closure(int $userId): array{0: GraphWorkflowRunner, 1: WorkflowRunner} $runnersFor
     */
    public static function workflowRunnerPerUser(WorkflowRepository $workflows, $graphRepository,
                                                 \Closure $runnersFor, ?RobotSkillPolicy $skills = null): callable
    {
        return static function (array $schedule) use ($workflows, $graphRepository, $runnersFor, $skills): array {
            $workflowId = (int) $schedule['workflow_id'];
            $workflow = $workflows->findById($workflowId);
            if (!$workflow) {
                return ['success' => false, 'error' => "Workflow #{$workflowId} not found"];
            }
            if (!$workflow->isEnabled()) {
                return ['success' => false, 'error' => "Workflow #{$workflowId} is disabled"];
            }
            $input = [];
            if (!empty($schedule['input_prompt'])) {
                $input['user_prompt'] = $schedule['input_prompt'];
                $input['prompt'] = $schedule['input_prompt'];
            }
            $userId = (int) $schedule['user_id'];
            if ($skills !== null && ($private = $skills->privateSkillsForOwner($userId, $workflowId)) !== []) {
                return ['success' => false, 'error' => RobotSkillPolicy::MESSAGE, 'code' => 'private_skills', 'skills' => $private];
            }
            [$graphRunner, $linearRunner] = $runnersFor($userId);
            return !empty($graphRepository->getNodes($workflowId))
                ? $graphRunner->run($workflow, $userId, $input)
                : $linearRunner->run($workflow, $userId, $input);
        };
    }

    /**
     * Runners for one user, built on the config applyDbSettings gives for them (one pair per user,
     * reused across that user's schedules in the tick).
     *
     * @return \Closure(int $userId): array{0: GraphWorkflowRunner, 1: WorkflowRunner}
     */
    public static function runnersPerUser(\PDO $db, array $config): \Closure
    {
        $built = [];
        return static function (int $userId) use ($db, $config, &$built): array {
            if (!isset($built[$userId])) {
                $userConfig = \Quantis\AIPortfolioAssistant\Services\LLMProviderResolver::applyDbSettings($db, $config, $userId);
                $assistant = new \Quantis\AIPortfolioAssistant\AIPortfolioAssistant($userConfig);
                $assistant->setDatabase($db);
                $agentRepository = new AgentRepository($db);
                $agentRunner = new AgentRunner($assistant->getLLMManager(), $assistant->getToolsManager(),
                    new \Quantis\AIPortfolioAssistant\Services\MCPToolsLoader($db), $db, $userConfig);
                $built[$userId] = [
                    (new GraphWorkflowRunner($db, $agentRepository, $agentRunner,
                        (new WorkflowRepository($db))->getGraphRepository(), $userConfig))
                        ->setProviderList(GraphWorkflowRunner::providerListFor($db, $config)),
                    new WorkflowRunner($db, $agentRepository, $agentRunner, $userConfig),
                ];
            }
            return $built[$userId];
        };
    }
}
