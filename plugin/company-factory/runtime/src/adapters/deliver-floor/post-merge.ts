// Post-merge decision protocol (D-021, guardrail factory.post_merge.review_decision; GAP-032, SPK-DF1 F12).
//  - The automated suite ALWAYS reruns on the merge commit (V2.1 §39.9): suite_rerun is true in every decision; DF's own
//    merge suite does this, and the independent verify_full (verify.ts) repeats it before closing.
//  - Whether an extra QA + Reviewer round runs on the job branch's final diff is decided by Michael (DF's PM), with Ruflo's
//    advice when Ruflo is on. Either one unsure, or the two disagreeing → the human is asked (approval bound to the merge
//    SHA; the approval itself is slice S6). Ruflo off → Michael alone, asking when unsure.
//  - "Unsure" = confidence below the policy threshold (D-031: the user confirmed 0.80). The threshold comes from the versioned
//    policy `post_merge.review_decision` (src/policy/store.ts): a change is a new policy version with an audit record, and
//    every decision stores the version it was taken under. Missing, malformed, out-of-range or non-finite confidence → unsure.
//  - Confidence alone never decides security or authorization (D-031): this decision only chooses whether an extra
//    QA/Review round runs; the suite rerun, the independent verification, the preflight and approvals are not affected.
//  - The decision is bound to the merge SHA, which must be the job branch head when the decision is taken, and it is stored
//    append-only with both inputs (one decision per job and merge SHA). The head is read by record() itself from
//    refs/heads/<branch> (review S4-R9: the first version compared two caller-supplied strings). A decision is always about
//    the current head: DF merges each card with --no-ff, so right after a merge the head is that merge commit; a decision
//    for an older merge is refused as stale and is taken again for the head that now stands.
import type pg from 'pg';
import { factoryError, type FactoryError } from '../../contract/errors.ts';
import { SHA, branchHead } from './git-tree.ts';

/** The value of policy version 1 (D-031); decisions use the policy passed in, never this constant. */
export const UNSURE_BELOW = 0.8;
export interface DecisionPolicy { version: number; unsure_below: number }
export interface Opinion { extra_round: boolean; confidence: number; rationale?: string }
export type Outcome = 'EXTRA_ROUND' | 'NO_EXTRA_ROUND' | 'ASK_HUMAN';
export interface PostMergeDecision {
  merge_sha: string;
  suite_rerun: true;
  outcome: Outcome;
  reason: string;
  michael: Opinion | null;
  ruflo: Opinion | null;
  policy_version: number;
}

const valid = (o: unknown): o is Opinion => {
  const x = o as Opinion | null;
  return !!x && typeof x.extra_round === 'boolean' && typeof x.confidence === 'number' && Number.isFinite(x.confidence) && x.confidence >= 0 && x.confidence <= 1;
};

export function decidePostMerge(i: { mergeSha: string; michael: unknown; ruflo: unknown; rufloEnabled: boolean; policy: DecisionPolicy }): PostMergeDecision {
  const michael = valid(i.michael) ? i.michael : null;
  const ruflo = i.rufloEnabled && valid(i.ruflo) ? i.ruflo : null;
  const UNSURE_BELOW = i.policy.unsure_below;
  const base = { merge_sha: i.mergeSha, suite_rerun: true as const, michael, ruflo, policy_version: i.policy.version };
  if (!(Number.isFinite(UNSURE_BELOW) && UNSURE_BELOW > 0 && UNSURE_BELOW <= 1)) return { ...base, outcome: 'ASK_HUMAN', reason: 'the decision policy is invalid' };
  const ask = (reason: string): PostMergeDecision => ({ ...base, outcome: 'ASK_HUMAN', reason });
  const as = (o: Opinion): Outcome => (o.extra_round ? 'EXTRA_ROUND' : 'NO_EXTRA_ROUND');
  if (!michael) return ask(i.michael === undefined || i.michael === null ? 'Michael gave no decision' : 'Michael\'s decision is malformed');
  if (michael.confidence < UNSURE_BELOW) return ask(`Michael is unsure (confidence ${michael.confidence} < ${UNSURE_BELOW})`);
  if (!i.rufloEnabled) return { ...base, outcome: as(michael), reason: 'Ruflo off: Michael decided with confidence' };
  if (!ruflo) return ask(i.ruflo === undefined || i.ruflo === null ? 'Ruflo is on but gave no advice' : 'Ruflo\'s advice is malformed');
  if (ruflo.confidence < UNSURE_BELOW) return ask(`Ruflo is unsure (confidence ${ruflo.confidence} < ${UNSURE_BELOW})`);
  if (ruflo.extra_round !== michael.extra_round) return ask('Michael and Ruflo disagree');
  return { ...base, outcome: as(michael), reason: 'Michael decided; Ruflo agrees; both confident' };
}

export class PostMergeStore {
  readonly #pool: pg.Pool;
  constructor(pool: pg.Pool) { this.#pool = pool; }

  /** Store the decision for (job, merge SHA). The merge SHA must be the job branch head now (read here from git). */
  async record(jobId: string, branch: { gitDir: string; name: string }, d: PostMergeDecision, now = new Date()): Promise<{ ok: true; seq: number } | FactoryError> {
    if (!SHA.test(d.merge_sha)) return factoryError('POST_MERGE_BAD_SHA', 'validation', 'merge SHA must be 40 hex characters', [{ field: 'merge_sha', reason: d.merge_sha }]);
    let currentHead: string;
    try { currentHead = await branchHead(branch.gitDir, branch.name); } catch (e) {
      return factoryError('POST_MERGE_HEAD_UNKNOWN', 'validation', 'the job branch head could not be read', [{ field: 'branch', reason: (e as Error).message }]);
    }
    if (d.merge_sha !== currentHead) return factoryError('POST_MERGE_STALE', 'conflict', 'the merge SHA is not the job branch head', [{ field: 'merge_sha', reason: `head is ${currentHead}` }]);
    const r = await this.#pool.query<{ seq: number }>(
      `INSERT INTO post_merge_decisions (job_id, merge_sha, outcome, suite_rerun, michael, ruflo, reason, decided_at, policy_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (job_id, merge_sha) DO NOTHING RETURNING seq`,
      [jobId, d.merge_sha, d.outcome, d.suite_rerun, JSON.stringify(d.michael), JSON.stringify(d.ruflo), d.reason, now, d.policy_version]);
    if (r.rowCount === 0) return factoryError('POST_MERGE_ALREADY_DECIDED', 'conflict', 'a decision for this merge SHA already exists', [{ field: 'merge_sha', reason: d.merge_sha }]);
    return { ok: true, seq: Number(r.rows[0]!.seq) };
  }

  async get(jobId: string, mergeSha: string): Promise<{ outcome: Outcome; reason: string; policy_version: number } | null> {
    const r = await this.#pool.query<{ outcome: Outcome; reason: string; policy_version: number }>('SELECT outcome, reason, policy_version FROM post_merge_decisions WHERE job_id = $1 AND merge_sha = $2', [jobId, mergeSha]);
    return r.rows[0] ?? null;
  }
}
