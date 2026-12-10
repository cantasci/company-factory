-- 002 — Execution Plan replay / idempotency registry (V2.1 §31.4). Verified as SPK-INT1 (SQLite); moved to Postgres in S2.
-- Each of issuer+plan_id, plan_hash, execution_id and idempotency_key binds to exactly one registration.
CREATE TABLE plan_registrations (
  issuer text NOT NULL, plan_id text NOT NULL, plan_hash text NOT NULL, execution_id text NOT NULL,
  idempotency_key text NOT NULL, status text NOT NULL, registered_at timestamptz NOT NULL,
  UNIQUE (issuer, plan_id), UNIQUE (plan_hash), UNIQUE (execution_id), UNIQUE (idempotency_key)
);
