// Deliver Floor's own plan gate through company-factory (D-041 step 4). After the person approved company-factory's plan,
// Deliver Floor plans the job (plan.md, board.json) and stops at awaiting_plan_approval (gates.plan is pinned on, pins.ts).
// The person then types /company-factory:approve or :reject, and this records the decision before DF is asked:
//   1. the active DF job is waiting at its plan gate and this round is not decided yet, it was started by company-factory
//      (factory_job_starts), its seals hold, and (to approve) its settings match the pin;
//   2. the decision is bound to the sha256 of plan.md and board.json as they are at that moment;
//   3. to approve, the job pin (branch, verify_full, lockfile install) is checked first: a plan whose test command cannot
//      be run independently, or that contradicts an existing pin, is not approved;
//   4. DF's own human command runs (the person typed it); DF's gate status is then read back from job.json, not from DF's
//      words, and the plan files are hashed again;
//   5. on approval with unchanged files the pin is written. Plan files changed while the decision was recorded → no pin,
//      and the independent verification refuses the job later (fail closed); the person is told to abort and start again.
// Everything runs under the repository lease, so two decisions cannot interleave. Records are append-only (migration 008).
import { join } from 'node:path';
import type pg from 'pg';
import { factoryError, type FactoryError } from '../contract/errors.ts';
import { JobPinStore, lockfileInstall, validatePin, type JobPin } from '../adapters/deliver-floor/job-pin.ts';
import { settingsViolations } from '../adapters/deliver-floor/pins.ts';
import { DfStateError, readDfState, readRegular, sealViolations, sha256, type DfState } from '../adapters/deliver-floor/state.ts';
import type { LeaseManager } from '../execution/lease.ts';

export interface DfGateConfig { root: string; repositoryId: string; holder: string }
/** Deliver Floor's own human command, as the person typed it: approve [note] | reject <what to change>. Returns DF's words. */
export type DfHumanCommand = (cmd: 'approve' | 'reject', typed: string) => Promise<string>;
export interface PlanFiles { plan_md_sha256: string; board_sha256: string }
export type DfGateDecision =
  | { ok: true; decision: 'approved'; dfJobId: string; files: PlanFiles; pin: JobPin; dfSays: string }
  | { ok: true; decision: 'rejected'; dfJobId: string; files: PlanFiles; dfSays: string };

const NOTHING = 'nothing was decided';

export class DfPlanGate {
  readonly #pool: pg.Pool;
  readonly #cfg: DfGateConfig;
  readonly #lease: LeaseManager;
  readonly #pins: JobPinStore;
  readonly #runDf: DfHumanCommand;

  constructor(pool: pg.Pool, cfg: DfGateConfig, deps: { lease: LeaseManager; pins: JobPinStore; runDf: DfHumanCommand }) {
    this.#pool = pool; this.#cfg = cfg; this.#lease = deps.lease; this.#pins = deps.pins; this.#runDf = deps.runDf;
  }

  /** The active DF job when it waits at its plan gate; null when there is none or it waits for nothing. */
  async waiting(): Promise<DfState | null> {
    try {
      const s = await readDfState(this.#cfg.root);
      return s.job.phase === 'awaiting_plan_approval' ? s : null;
    } catch (e) { if (e instanceof DfStateError) return null; throw e; }
  }

  #files(s: DfState): PlanFiles | FactoryError {
    try {
      const plan = readRegular(join(s.jobDir, 'plan.md')), board = readRegular(join(s.jobDir, 'board.json'));
      if (plan === null || board === null) return factoryError('DF_PLAN_MISSING', 'validation', `plan.md or board.json is missing in job ${s.jobId}; ${NOTHING}`);
      return { plan_md_sha256: sha256(plan), board_sha256: sha256(board) };
    } catch (e) {
      if (e instanceof DfStateError) return factoryError(e.code, 'validation', `${e.message}; ${NOTHING}`);
      throw e;
    }
  }

  /** The pin an approval writes, from job.json as it is now. */
  #pinOf(s: DfState, by: string): JobPin {
    const setup = typeof s.job.settings.worktree_setup === 'string' ? s.job.settings.worktree_setup.trim() : '';
    return {
      job_id: s.jobId, repo: this.#cfg.root, branch: s.job.branch,
      verify_full: typeof s.job.settings.verify_full === 'string' ? s.job.settings.verify_full : '',
      install: setup && lockfileInstall(setup) ? setup : null,
      pinned_by: by,
    };
  }

  async decide(decision: 'approved' | 'rejected', decidedBy: string, typed: string, now = new Date()): Promise<DfGateDecision | FactoryError> {
    if (decision === 'rejected' && !typed.trim()) return factoryError('REJECT_REASON_REQUIRED', 'validation', 'say what to change in the plan: /company-factory:reject <what to change>');
    let s: DfState;
    try { s = await readDfState(this.#cfg.root); } catch (e) {
      if (e instanceof DfStateError) return factoryError('DF_STATE_UNREADABLE', 'validation', `${e.message}; ${NOTHING}`);
      throw e;
    }
    if (s.job.phase !== 'awaiting_plan_approval')
      return factoryError('NO_DF_PLAN_WAITING', 'conflict', `no plan is waiting for a decision (Deliver Floor job ${s.jobId} is in phase ${s.job.phase})`);
    // One decision per plan round: DF clears gates.plan when it enters awaiting_plan_approval (a revised plan after a
    // rejection), so a status here means this round was already decided. DF itself would record a second decision.
    const already = (s.job.gates as { plan?: { status?: string } | null } | undefined)?.plan?.status;
    if (already) return factoryError('DF_PLAN_ALREADY_DECIDED', 'conflict', `the plan of job ${s.jobId} was already ${already}; a decision is used once (a revised plan comes back to the gate)`);
    const tampered = sealViolations(s);
    if (tampered.length) return factoryError('DF_STATE_TAMPERED', 'authorization', `job ${s.jobId} was changed outside Deliver Floor; ${NOTHING}`, tampered.map((v) => ({ field: v.check, reason: v.detail })));
    if (decision === 'approved') {
      const drift = settingsViolations(s.job);
      if (drift.length) return factoryError('DF_SETTINGS_DRIFT', 'authorization', `job ${s.jobId} does not have company-factory's settings pin; ${NOTHING}`, drift.map((v) => ({ field: v.check, reason: v.detail })));
    }
    const started = await this.#pool.query<{ plan_hash: string }>("SELECT plan_hash FROM factory_job_starts WHERE df_job_id = $1 AND outcome = 'started'", [s.jobId]);
    if (started.rowCount !== 1)
      return factoryError('DF_JOB_NOT_FROM_FACTORY', 'validation', `Deliver Floor job ${s.jobId} was not started through company-factory (/company-factory:start); ${NOTHING}`);
    const planHash = started.rows[0]!.plan_hash;
    const files = this.#files(s);
    if ('error' in files) return files;

    let pin: JobPin | null = null, pinExists = false;
    if (decision === 'approved') {
      pin = this.#pinOf(s, decidedBy);
      const bad = validatePin(pin);
      if (bad) return factoryError(bad.error.code, bad.error.category,
        `${bad.error.message}: the plan's test command (verify_full) must be a plain command that company-factory can run on its own before delivery; ask Michael to set it, then approve; ${NOTHING}`, bad.error.details);
      const existing = await this.#pins.get(s.jobId);
      if (existing) {
        if (existing.branch !== pin.branch || existing.verify_full !== pin.verify_full || (existing.install ?? null) !== pin.install)
          return factoryError('JOB_PIN_CONFLICT', 'conflict', `job ${s.jobId} is already pinned to branch ${existing.branch} and ${JSON.stringify(existing.verify_full)}; a change needs a new job; ${NOTHING}`);
        pinExists = true;
      }
    }

    const repo = this.#cfg.repositoryId;
    const token = await this.#lease.acquire(repo, this.#cfg.holder, 120);
    if (token == null) return factoryError('LEASE_HELD', 'conflict', `another company-factory process holds this repository; ${NOTHING}`, [], true);
    try {
      const ins = await this.#pool.query<{ seq: string }>(
        'INSERT INTO df_plan_decisions (df_job_id, plan_hash, plan_md_sha256, board_sha256, decision, decided_by, note, decided_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING seq',
        [s.jobId, planHash, files.plan_md_sha256, files.board_sha256, decision, decidedBy, typed.slice(0, 2000), now]);
      const seq = ins.rows[0]!.seq;
      const dfSays = await this.#runDf(decision === 'approved' ? 'approve' : 'reject', typed);

      let after: DfState | null = null;
      try { after = await readDfState(this.#cfg.root); } catch (e) { if (!(e instanceof DfStateError)) throw e; }
      const gate = after?.job.id === s.jobId ? (after.job.gates as { plan?: { status?: string } | null } | undefined)?.plan?.status : undefined;
      const filesAfter = after ? this.#files(after) : null;
      const unchanged = !!filesAfter && !('error' in filesAfter)
        && filesAfter.plan_md_sha256 === files.plan_md_sha256 && filesAfter.board_sha256 === files.board_sha256;

      let result: DfGateDecision | FactoryError;
      if (gate !== decision) {
        result = factoryError('DF_REFUSED', 'conflict', `Deliver Floor did not record the decision (its plan gate says ${JSON.stringify(gate ?? null)})`, [{ field: 'deliver_floor', reason: dfSays.trim().slice(0, 1000) }]);
      } else if (!unchanged) {
        result = factoryError('DF_PLAN_CHANGED', 'conflict',
          `Deliver Floor recorded the ${decision === 'approved' ? 'approval' : 'rejection'}, but plan.md or board.json changed while it was recorded: what was decided is not what is there now. ${decision === 'approved' ? 'No job pin was written, so the independent verification will refuse this job: abort it (/company-factory:abort <why>) and start again.' : 'Look at the plan again before the next decision.'}`);
      } else if (decision === 'rejected') {
        result = { ok: true, decision, dfJobId: s.jobId, files, dfSays };
      } else {
        const pinned = pinExists ? { ok: true as const } : await this.#pins.pin(pin!, now);
        result = pinned.ok ? { ok: true, decision, dfJobId: s.jobId, files, pin: pin!, dfSays }
          : factoryError(pinned.error.code, pinned.error.category, `Deliver Floor recorded the approval but the job pin failed: ${pinned.error.message}; the independent verification will refuse this job`, pinned.error.details);
      }
      await this.#pool.query('INSERT INTO df_plan_decision_results VALUES ($1,$2,$3,$4,$5)', [
        seq, result.ok ? (decision === 'approved' ? 'approved_and_pinned' : 'rejected') : result.error.code, unchanged,
        result.ok ? (decision === 'approved' ? `pin: ${pin!.branch} | ${pin!.verify_full} | ${pin!.install ?? '-'}` : 'rejected at DF plan gate') : result.error.message.slice(0, 2000),
        new Date(),
      ]);
      return result;
    } finally { await this.#lease.release(repo, this.#cfg.holder, token); }
  }
}
