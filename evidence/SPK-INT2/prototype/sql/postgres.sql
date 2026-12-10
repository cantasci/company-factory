-- SPK-INT2 — Postgres version of the ledger. EXECUTED on 2026-12-08 (postgres:17-alpine in Docker), see 02-ledger-postgres-tests.log.
-- Same tables and rules as sql/sqlite.sql; concurrency via row locks (SELECT ... FOR UPDATE) instead of SQLite's database lock.
-- Change against the 2026-12-07 design: a statement-level BEFORE TRUNCATE trigger. Row-level triggers do not fire on
-- TRUNCATE, so the design's append-only rule could be bypassed (shown by a test).
-- Lock order everywhere: budgets row first, then the reservation row (no lock cycles).

CREATE TABLE pricing (
  provider_id text NOT NULL, model_id text NOT NULL, pricing_version text NOT NULL, currency char(3) NOT NULL DEFAULT 'USD',
  input_micro_per_mtok bigint NOT NULL, output_micro_per_mtok bigint NOT NULL, cached_input_micro_per_mtok bigint NOT NULL,
  effective_from timestamptz NOT NULL, effective_until timestamptz, source text NOT NULL,
  PRIMARY KEY (provider_id, model_id, pricing_version)
);

CREATE TABLE budgets (
  execution_id text PRIMARY KEY, organization_id text NOT NULL, project_id text NOT NULL, job_id text NOT NULL, task_id text NOT NULL,
  pricing_version text NOT NULL,
  max_cost_micro bigint NOT NULL, max_input_tokens bigint NOT NULL, max_output_tokens bigint NOT NULL,
  max_requests integer NOT NULL, max_retry_cost_micro bigint NOT NULL,
  reserved_cost_micro bigint NOT NULL DEFAULT 0, reserved_input bigint NOT NULL DEFAULT 0, reserved_output bigint NOT NULL DEFAULT 0,
  consumed_cost_micro bigint NOT NULL DEFAULT 0, consumed_input bigint NOT NULL DEFAULT 0, consumed_output bigint NOT NULL DEFAULT 0,
  requests integer NOT NULL DEFAULT 0, retry_cost_micro bigint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PAUSED','CLOSED')), pause_reason text,
  CHECK (reserved_cost_micro >= 0 AND reserved_input >= 0 AND reserved_output >= 0)
);

CREATE TABLE reservations (
  reservation_id text PRIMARY KEY, execution_id text NOT NULL REFERENCES budgets(execution_id),
  agent_id text NOT NULL, provider_id text NOT NULL, model_id text NOT NULL, is_retry boolean NOT NULL DEFAULT false,
  reserved_input bigint NOT NULL, reserved_output bigint NOT NULL, reserved_cost_micro bigint NOT NULL,
  currency char(3) NOT NULL DEFAULT 'USD', pricing_version text NOT NULL,
  created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('ACTIVE','CONSUMED','RELEASED','EXPIRED','RECONCILIATION_REQUIRED')),
  actual_input bigint, actual_output bigint, actual_cached bigint, actual_cost_micro bigint
);
CREATE INDEX reservations_active_expiry ON reservations (expires_at) WHERE status = 'ACTIVE';

CREATE TABLE ledger_events (
  seq bigserial PRIMARY KEY, event_id text NOT NULL UNIQUE, execution_id text NOT NULL, reservation_id text,
  type text NOT NULL, payload jsonb NOT NULL, at timestamptz NOT NULL
);
CREATE FUNCTION ledger_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'ledger_events is append-only'; END $$;
CREATE TRIGGER ledger_events_no_update BEFORE UPDATE OR DELETE ON ledger_events FOR EACH ROW EXECUTE FUNCTION ledger_events_append_only();
CREATE TRIGGER ledger_events_no_truncate BEFORE TRUNCATE ON ledger_events FOR EACH STATEMENT EXECUTE FUNCTION ledger_events_append_only();
-- Defence in depth: the application role gets INSERT/SELECT only on ledger_events (see test "application role").

-- Execution lease with fencing (V2.1 §34.1, GAP-027): one writer per Deliver Floor repository.
CREATE TABLE repo_leases (
  repository_id text PRIMARY KEY, holder text, fencing_token bigint NOT NULL DEFAULT 0, expires_at timestamptz
);
CREATE TABLE fenced_writes (
  seq bigserial PRIMARY KEY, repository_id text NOT NULL, fencing_token bigint NOT NULL, holder text NOT NULL, what text NOT NULL, at timestamptz NOT NULL
);
