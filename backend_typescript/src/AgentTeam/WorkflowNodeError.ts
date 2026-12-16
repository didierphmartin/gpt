/** A Workflow node whose workflow cannot be used as a step (WorkflowNodeGraph.expand); the message names both. Mirrors WorkflowNodeError.php. */
export class WorkflowNodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowNodeError';
  }
}
