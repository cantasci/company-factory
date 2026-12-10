-- 004 — Deliver Floor adapter records (slice S4): independent verify_full runs (factory.df.independent_verify, GAP-057)
-- and post-merge review decisions (D-021, GAP-032). Both append-only. Job pins (review S4-R1): the branch and verify_full
-- that the independent verification uses, recorded once at approval, outside the agent-writable repository.

CREATE TABLE df_job_pins (
  job_id text PRIMARY KEY, repo text NOT NULL, branch text NOT NULL, verify_full text NOT NULL,
  pinned_by text NOT NULL, pinned_at timestamptz NOT NULL
);
CREATE TRIGGER df_job_pins_no_update BEFORE UPDATE OR DELETE ON df_job_pins FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER df_job_pins_no_truncate BEFORE TRUNCATE ON df_job_pins FOR EACH STATEMENT EXECUTE FUNCTION append_only();

CREATE TABLE df_verifications (
  seq bigserial PRIMARY KEY,
  job_id text NOT NULL, branch text NOT NULL,
  head text NOT NULL CHECK (head ~ '^[0-9a-f]{40}$'),
  command text NOT NULL,
  result text NOT NULL CHECK (result IN ('PASS','FAIL')),
  exit_code integer,
  df_claim text NOT NULL CHECK (df_claim IN ('PASS','FAIL','NONE')),
  detail jsonb NOT NULL,
  at timestamptz NOT NULL
);
CREATE INDEX df_verifications_lookup ON df_verifications (job_id, head, command, seq);
CREATE TRIGGER df_verifications_no_update BEFORE UPDATE OR DELETE ON df_verifications FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER df_verifications_no_truncate BEFORE TRUNCATE ON df_verifications FOR EACH STATEMENT EXECUTE FUNCTION append_only();

CREATE TABLE post_merge_decisions (
  seq bigserial PRIMARY KEY,
  job_id text NOT NULL,
  merge_sha text NOT NULL CHECK (merge_sha ~ '^[0-9a-f]{40}$'),
  outcome text NOT NULL CHECK (outcome IN ('EXTRA_ROUND','NO_EXTRA_ROUND','ASK_HUMAN')),
  suite_rerun boolean NOT NULL CHECK (suite_rerun),
  michael jsonb NOT NULL, ruflo jsonb NOT NULL,
  reason text NOT NULL,
  decided_at timestamptz NOT NULL,
  UNIQUE (job_id, merge_sha)
);
CREATE TRIGGER post_merge_decisions_no_update BEFORE UPDATE OR DELETE ON post_merge_decisions FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER post_merge_decisions_no_truncate BEFORE TRUNCATE ON post_merge_decisions FOR EACH STATEMENT EXECUTE FUNCTION append_only();
