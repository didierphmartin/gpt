-- Debug mode: a workflow property, like mlflow_tracing. When on, every node's
-- output is kept and each node can run or reuse its last output.
-- Off (0) for every existing workflow.
-- Runs against the CONTEXTS database (netfo587_chatbot), where workflows live.
ALTER TABLE agent_workflows
  ADD COLUMN debug_mode TINYINT(1) NOT NULL DEFAULT 0
  AFTER mlflow_tracing;
