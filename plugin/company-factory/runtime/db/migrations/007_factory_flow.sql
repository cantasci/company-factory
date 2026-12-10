-- 007 — the entry flow (D-041): a person's request, Ruflo's advice, the signed delivery plan, the person's decision on it
-- (once, bound to the plan hash) and the start of the Deliver Floor job. All tables append-only.

CREATE TABLE factory_proposals (
  plan_hash text PRIMARY KEY,
  job_id text NOT NULL UNIQUE,
  execution_id text NOT NULL UNIQUE,
  repository_id text NOT NULL,
  repo_root text NOT NULL,
  request text NOT NULL,
  plan jsonb NOT NULL,
  advice text NOT NULL,
  advice_execution_id text NOT NULL,
  proposed_by text NOT NULL,
  proposed_at timestamptz NOT NULL
);
CREATE INDEX factory_proposals_repo ON factory_proposals (repository_id, proposed_at DESC);
CREATE TRIGGER factory_proposals_no_update BEFORE UPDATE OR DELETE ON factory_proposals FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER factory_proposals_no_truncate BEFORE TRUNCATE ON factory_proposals FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- One decision per plan: the primary key makes an approval single-use.
CREATE TABLE factory_decisions (
  plan_hash text PRIMARY KEY REFERENCES factory_proposals (plan_hash),
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  decided_by text NOT NULL,
  note text NOT NULL,
  decided_at timestamptz NOT NULL
);
CREATE TRIGGER factory_decisions_no_update BEFORE UPDATE OR DELETE ON factory_decisions FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER factory_decisions_no_truncate BEFORE TRUNCATE ON factory_decisions FOR EACH STATEMENT EXECUTE FUNCTION append_only();

CREATE TABLE factory_job_starts (
  plan_hash text PRIMARY KEY REFERENCES factory_decisions (plan_hash),
  df_job_id text,
  outcome text NOT NULL,
  detail text NOT NULL,
  at timestamptz NOT NULL
);
CREATE TRIGGER factory_job_starts_no_update BEFORE UPDATE OR DELETE ON factory_job_starts FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER factory_job_starts_no_truncate BEFORE TRUNCATE ON factory_job_starts FOR EACH STATEMENT EXECUTE FUNCTION append_only();
