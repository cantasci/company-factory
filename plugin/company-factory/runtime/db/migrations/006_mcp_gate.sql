-- 006 — the MCP tool gate (slice S5; D-020, D-035, D-039; GAP-055). Every MCP tool call inside a factory execution is bound
-- to a verified execution plan and to the tool policy version pinned when the execution was bound. All tables append-only.

CREATE TABLE mcp_executions (
  execution_id text PRIMARY KEY,
  plan_hash text NOT NULL,
  capabilities text[] NOT NULL,
  max_retries integer NOT NULL,
  tool_policy_version integer NOT NULL,
  expires_at timestamptz NOT NULL,
  bound_by text NOT NULL,
  bound_at timestamptz NOT NULL
);
CREATE TRIGGER mcp_executions_no_update BEFORE UPDATE OR DELETE ON mcp_executions FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER mcp_executions_no_truncate BEFORE TRUNCATE ON mcp_executions FOR EACH STATEMENT EXECUTE FUNCTION append_only();

CREATE TABLE mcp_execution_ends (
  execution_id text PRIMARY KEY REFERENCES mcp_executions (execution_id),
  reason text NOT NULL,
  ended_at timestamptz NOT NULL
);
CREATE TRIGGER mcp_execution_ends_no_update BEFORE UPDATE OR DELETE ON mcp_execution_ends FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER mcp_execution_ends_no_truncate BEFORE TRUNCATE ON mcp_execution_ends FOR EACH STATEMENT EXECUTE FUNCTION append_only();

CREATE TABLE mcp_gate_decisions (
  seq bigserial PRIMARY KEY,
  execution_id text,
  tool_use_id text,
  host text NOT NULL,
  server text,
  tool text,
  decision text NOT NULL CHECK (decision IN ('allow','deny')),
  code text NOT NULL,
  reason text NOT NULL,
  tool_policy_version integer,
  args_sha256 text,
  at timestamptz NOT NULL
);
-- One decision per tool call id within an execution: a replayed id cannot be allowed twice.
CREATE UNIQUE INDEX mcp_gate_once ON mcp_gate_decisions (execution_id, tool_use_id) WHERE execution_id IS NOT NULL AND tool_use_id IS NOT NULL;
CREATE TRIGGER mcp_gate_decisions_no_update BEFORE UPDATE OR DELETE ON mcp_gate_decisions FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER mcp_gate_decisions_no_truncate BEFORE TRUNCATE ON mcp_gate_decisions FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- D-035 / GAP-069: nothing is exposed until each tool is proven by a test; tools are added as new policy versions.
INSERT INTO policy_versions (name, version, value, previous, changed_by, reason, at)
VALUES ('mcp.tool_policy', 1, '{"tools": {}}', NULL, 'D-035', 'no MCP tool exposed until each one is proven by a test (GAP-069)', '2026-12-08T00:00:00Z');
