-- SPK-INT2 ledger schema (SQLite run of the prototype). Amounts in integer micro-USD (1 USD = 1,000,000).
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 10000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS pricing (
  provider_id TEXT NOT NULL, model_id TEXT NOT NULL, pricing_version TEXT NOT NULL, currency TEXT NOT NULL DEFAULT 'USD',
  input_micro_per_mtok INTEGER NOT NULL, output_micro_per_mtok INTEGER NOT NULL, cached_input_micro_per_mtok INTEGER NOT NULL,
  effective_from TEXT NOT NULL, effective_until TEXT, source TEXT NOT NULL,
  PRIMARY KEY (provider_id, model_id, pricing_version)
);

CREATE TABLE IF NOT EXISTS budgets (
  execution_id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, project_id TEXT NOT NULL, job_id TEXT NOT NULL, task_id TEXT NOT NULL,
  pricing_version TEXT NOT NULL,                              -- frozen at execution start (V2.1 §32.4)
  max_cost_micro INTEGER NOT NULL, max_input_tokens INTEGER NOT NULL, max_output_tokens INTEGER NOT NULL,
  max_requests INTEGER NOT NULL, max_retry_cost_micro INTEGER NOT NULL,
  reserved_cost_micro INTEGER NOT NULL DEFAULT 0, reserved_input INTEGER NOT NULL DEFAULT 0, reserved_output INTEGER NOT NULL DEFAULT 0,
  consumed_cost_micro INTEGER NOT NULL DEFAULT 0, consumed_input INTEGER NOT NULL DEFAULT 0, consumed_output INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0, retry_cost_micro INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PAUSED','CLOSED')),
  pause_reason TEXT
);

CREATE TABLE IF NOT EXISTS reservations (
  reservation_id TEXT PRIMARY KEY, execution_id TEXT NOT NULL REFERENCES budgets(execution_id),
  agent_id TEXT NOT NULL, provider_id TEXT NOT NULL, model_id TEXT NOT NULL, is_retry INTEGER NOT NULL DEFAULT 0,
  reserved_input INTEGER NOT NULL, reserved_output INTEGER NOT NULL, reserved_cost_micro INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD', pricing_version TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE','CONSUMED','RELEASED','EXPIRED','RECONCILIATION_REQUIRED')),
  actual_input INTEGER, actual_output INTEGER, actual_cached INTEGER, actual_cost_micro INTEGER
);

CREATE TABLE IF NOT EXISTS ledger_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,       -- idempotent event processing
  execution_id TEXT NOT NULL, reservation_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, at TEXT NOT NULL
);
-- Immutable audit history (V2.1 §32.7)
CREATE TRIGGER IF NOT EXISTS ledger_events_no_update BEFORE UPDATE ON ledger_events BEGIN SELECT RAISE(ABORT, 'ledger_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_events_no_delete BEFORE DELETE ON ledger_events BEGIN SELECT RAISE(ABORT, 'ledger_events is append-only'); END;
