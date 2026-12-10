-- 005 — versioned operator policies with an audit trail (D-031), and the dependency-install command of a job pin (D-033).
-- A policy value is never updated in place: a change inserts the next version with who, why and the previous value.
-- The table is append-only, so the audit trail is the table itself.

CREATE TABLE policy_versions (
  name text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  value jsonb NOT NULL,
  previous jsonb,
  changed_by text NOT NULL,
  reason text NOT NULL,
  at timestamptz NOT NULL,
  PRIMARY KEY (name, version)
);
CREATE TRIGGER policy_versions_no_update BEFORE UPDATE OR DELETE ON policy_versions FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER policy_versions_no_truncate BEFORE TRUNCATE ON policy_versions FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- D-031: the user confirmed "unsure" = confidence below 0.80 for the post-merge decision (D-021).
INSERT INTO policy_versions (name, version, value, previous, changed_by, reason, at)
VALUES ('post_merge.review_decision', 1, '{"unsure_below": 0.8}', NULL, 'user (D-031)', 'D-021 threshold confirmed on 2026-12-08', '2026-12-08T00:00:00Z');

-- Every post-merge decision records the policy version it was taken under.
ALTER TABLE post_merge_decisions ADD COLUMN policy_version integer;

-- D-033 (GAP-066): the lockfile-bound install command of a job, pinned like verify_full (NULL = no install step).
ALTER TABLE df_job_pins ADD COLUMN install text;
