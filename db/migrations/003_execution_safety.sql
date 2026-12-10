-- 003 — execution safety state for incident response (V2.1 §33.7) and the meter fail-safe pause (§32.5-32.6).
-- Promoted from SPK-INT3 (incident.mjs), which kept the hold in memory: a restart would have resumed the execution. Here the
-- hold is durable. Two independent latches: security_hold (cleared only with a verified human security clearance bound to
-- the latest incident) and meter_paused (cleared only when the meter is healthy). Tools run only when both are false.

CREATE TABLE execution_safety (
  execution_id text PRIMARY KEY,
  security_hold boolean NOT NULL DEFAULT false,
  hold_incident_seq bigint,
  meter_paused boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL,
  CHECK (NOT security_hold OR hold_incident_seq IS NOT NULL)
);
-- A hold row is changed only through the store's guarded updates; deleting it would silently clear a hold (review R7).
CREATE TRIGGER execution_safety_no_delete BEFORE DELETE ON execution_safety FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER execution_safety_no_truncate BEFORE TRUNCATE ON execution_safety FOR EACH STATEMENT EXECUTE FUNCTION append_only();

CREATE TABLE safety_events (
  seq bigserial PRIMARY KEY, execution_id text NOT NULL,
  type text NOT NULL CHECK (type IN ('SECURITY_INCIDENT','METER_FAILURE','METER_RECOVERED','SECURITY_CLEARANCE','RESUME_REFUSED')),
  detail jsonb NOT NULL, at timestamptz NOT NULL
);
CREATE INDEX safety_events_execution ON safety_events (execution_id, seq);
CREATE TRIGGER safety_events_no_update BEFORE UPDATE OR DELETE ON safety_events FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER safety_events_no_truncate BEFORE TRUNCATE ON safety_events FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- Credentials revoked by an incident; the credential broker (S6/S7) refuses any credential listed here.
CREATE TABLE revoked_credentials (
  credential_id text PRIMARY KEY, execution_id text NOT NULL, incident_seq bigint NOT NULL, revoked_at timestamptz NOT NULL
);
CREATE TRIGGER revoked_credentials_no_update BEFORE UPDATE OR DELETE ON revoked_credentials FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER revoked_credentials_no_truncate BEFORE TRUNCATE ON revoked_credentials FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- A clearance is used once.
CREATE TABLE used_clearances (
  clearance_id text PRIMARY KEY, execution_id text NOT NULL, incident_seq bigint NOT NULL, approver text NOT NULL, used_at timestamptz NOT NULL
);
CREATE TRIGGER used_clearances_no_update BEFORE UPDATE OR DELETE ON used_clearances FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER used_clearances_no_truncate BEFORE TRUNCATE ON used_clearances FOR EACH STATEMENT EXECUTE FUNCTION append_only();
