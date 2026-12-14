-- Digital twin: a twin is a workflow with kind='twin'; its links carry label metadata in meta.
ALTER TABLE agent_workflows ADD COLUMN kind varchar(16) NOT NULL DEFAULT 'workflow';
ALTER TABLE workflow_edges ADD COLUMN meta json NULL;
