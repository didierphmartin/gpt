"""Port of backend/src/AgentTeam/Services/WorkflowNodeError.php."""
from __future__ import annotations


class WorkflowNodeError(RuntimeError):
    """A Workflow node whose workflow cannot be used as a step (WorkflowNodeGraph.expand); the message names both."""
