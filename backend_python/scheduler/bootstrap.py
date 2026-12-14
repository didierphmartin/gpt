"""Port of backend/scheduler/bootstrap.php.

What the scheduler's CLI scripts share (run_scheduled_workflows.py, run_schedule.py): config, the CONTEXTS
database, the schedule service and the callable that runs one schedule's workflow once.

PHP's bootstrap throws a RuntimeException ('Configuration file not found' / 'Database connection failed: ...');
this one raises RuntimeError with the same texts (the config is env-based here: a ConfigError stands in for the
missing file). `close()` releases the assistant's HTTP clients and the connection (PHP's process just exits).
"""
from __future__ import annotations

from app.agent_team.services.schedule_tick import ScheduleTick
from app.agent_team.services.scheduled_workflow_service import ScheduledWorkflowService
from app.agent_team.services.workflow_repository import WorkflowRepository
from app.config import ConfigError, load_config
from app.db import open_primary
from app.services.robot_skill_policy import RobotSkillPolicy
from app.services.skill_store import SkillStore


def boot() -> dict:
    try:
        config = load_config()
    except ConfigError as e:
        raise RuntimeError(str(e)) from e
    try:
        db = open_primary(config)
    except Exception as e:  # noqa: BLE001 -- PHP: catch (PDOException $e)
        raise RuntimeError(f'Database connection failed: {e}') from e

    workflowRepository = WorkflowRepository(db)
    graphRepository = workflowRepository.getGraphRepository()
    # Runners per schedule user (owner or robot), on the config built for that user: their GitHub Copilot
    # choice decides where the model calls go.
    runnersFor = ScheduleTick.runnersPerUser(db, config)

    def close() -> None:
        runnersFor.close()
        db.close()

    return {
        'config': config,
        'pdo': db,
        'schedules': ScheduledWorkflowService(db),
        'runSchedule': ScheduleTick.workflowRunnerPerUser(
            workflowRepository, graphRepository, runnersFor,
            RobotSkillPolicy(db, config, SkillStore.fromEnv(config))),
        'close': close,
    }
