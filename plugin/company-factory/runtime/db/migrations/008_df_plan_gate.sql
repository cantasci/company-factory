-- 008 — Deliver Floor's own plan gate through company-factory (D-041 step 4). The person's decision on DF's plan is recorded
-- bound to the sha256 of the plan files they were shown (plan.md, board.json), and to the company-factory plan that started
-- the job; the result of DF's own command is recorded next to it. On approval the job pin (df_job_pins) is written.
-- Append-only: a decision is recorded before DF is asked, so a crash in between still leaves the record.

CREATE TABLE df_plan_decisions (
  seq bigserial PRIMARY KEY,
  df_job_id text NOT NULL,
  plan_hash text NOT NULL REFERENCES factory_job_starts (plan_hash),
  plan_md_sha256 text NOT NULL CHECK (plan_md_sha256 ~ '^[0-9a-f]{64}$'),
  board_sha256 text NOT NULL CHECK (board_sha256 ~ '^[0-9a-f]{64}$'),
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  decided_by text NOT NULL,
  note text NOT NULL,
  decided_at timestamptz NOT NULL
);
CREATE INDEX df_plan_decisions_job ON df_plan_decisions (df_job_id, seq DESC);
CREATE TRIGGER df_plan_decisions_no_update BEFORE UPDATE OR DELETE ON df_plan_decisions FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER df_plan_decisions_no_truncate BEFORE TRUNCATE ON df_plan_decisions FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- What happened after the decision: DF's gate status read back from job.json, whether the plan files were still the ones
-- decided on, and the pin.
CREATE TABLE df_plan_decision_results (
  seq bigint PRIMARY KEY REFERENCES df_plan_decisions (seq),
  outcome text NOT NULL,
  plan_unchanged boolean NOT NULL,
  detail text NOT NULL,
  at timestamptz NOT NULL
);
CREATE TRIGGER df_plan_decision_results_no_update BEFORE UPDATE OR DELETE ON df_plan_decision_results FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER df_plan_decision_results_no_truncate BEFORE TRUNCATE ON df_plan_decision_results FOR EACH STATEMENT EXECUTE FUNCTION append_only();
