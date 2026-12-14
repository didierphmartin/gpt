<?php
/**
 * What the scheduler's CLI scripts share (run-scheduled-workflows.php, bin/run-schedule.php): config, the CONTEXTS
 * database, the schedule service and the callable that runs one schedule's workflow once.
 */
declare(strict_types=1);

require_once __DIR__ . '/../vendor/autoload.php';

use AgentTeam\Services\ScheduledWorkflowService;
use AgentTeam\Services\ScheduleTick;
use AgentTeam\Services\WorkflowRepository;
use Quantis\AIPortfolioAssistant\Services\RobotSkillPolicy;
use Quantis\AIPortfolioAssistant\Services\SkillStore;

$configPath = __DIR__ . '/../config/ai_config.php';
if (!file_exists($configPath)) {
    throw new \RuntimeException('Configuration file not found');
}
$config = require $configPath;

try {
    $dbConfig = $config['contexts_database'] ?? $config['database'];
    $pdo = new PDO("mysql:host={$dbConfig['host']};dbname={$dbConfig['database']};charset={$dbConfig['charset']}",
        $dbConfig['username'], $dbConfig['password'], [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
} catch (PDOException $e) {
    throw new \RuntimeException('Database connection failed: ' . $e->getMessage());
}

$workflowRepository = new WorkflowRepository($pdo);
$graphRepository = $workflowRepository->getGraphRepository();

return [
    'config' => $config,
    'pdo' => $pdo,
    'schedules' => new ScheduledWorkflowService($pdo),
    // Runners per schedule user (owner or robot), on the config built for that user: their GitHub Copilot
    // choice decides where the model calls go.
    'runSchedule' => ScheduleTick::workflowRunnerPerUser($workflowRepository, $graphRepository,
        ScheduleTick::runnersPerUser($pdo, $config),
        new RobotSkillPolicy($pdo, $config, SkillStore::fromEnv($config))),
];
