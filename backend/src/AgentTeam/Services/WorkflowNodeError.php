<?php

declare(strict_types=1);

namespace AgentTeam\Services;

/** A Workflow node whose workflow cannot be used as a step (WorkflowNodeGraph::expand); the message names both. */
final class WorkflowNodeError extends \RuntimeException
{
}
