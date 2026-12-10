// What the independent verification runs, pinned outside the agent-writable repository (review S4-R1). DF's seal is an
// unkeyed sha256: whoever can rewrite job.json can rewrite its seal, so a seal check cannot tell a forged job.json from a
// real one. The job branch and verify_full are therefore recorded in the adapter's own database when the job is approved
// (once; append-only), and the verification uses the pinned values and refuses when job.json says something else.
// Who pins: the approval step (slice S6 makes this a signed human approval); until then the API is called by the operator.
import type pg from 'pg';
import { factoryError, type FactoryError } from '../../contract/errors.ts';
import { BRANCH } from './git-tree.ts';
import { parseSimpleCommand } from './simple-command.ts';
import type { DfJob, Violation } from './state.ts';

export interface JobPin {
  job_id: string; repo: string; branch: string; verify_full: string; pinned_by: string;
  /** D-033 (GAP-066): the lockfile-bound dependency install run before verify_full (null = none). */
  install?: string | null;
}

/** Install commands that are bound to a lockfile (D-033). Only npm for now; others are added with their own tests. */
export const LOCKFILE_INSTALLS: readonly { executable: string; args: readonly string[]; lockfiles: readonly string[] }[] = [
  { executable: 'npm', args: ['ci'], lockfiles: ['package-lock.json', 'npm-shrinkwrap.json'] },
];
export function lockfileInstall(install: string): (typeof LOCKFILE_INSTALLS)[number] | null {
  const c = parseSimpleCommand(install);
  if (!c.ok) return null;
  return LOCKFILE_INSTALLS.find((l) => l.executable === c.command.executable && c.command.args?.slice(0, l.args.length).join(' ') === l.args.join(' ')
    && (c.command.args ?? []).slice(l.args.length).every((a) => ['--ignore-scripts', '--no-audit', '--no-fund', '--offline', '--prefer-offline'].includes(a))) ?? null;
}

/** Differences between job.json and the pin (as preflight violations). */
export function jobPinViolations(job: Pick<DfJob, 'id' | 'branch' | 'settings'>, pin: JobPin | null): Violation[] {
  if (!pin) return [{ check: 'job_pin', detail: `job ${job.id} has no pinned branch/verify_full` }];
  const v: Violation[] = [];
  if (job.id !== pin.job_id) v.push({ check: 'job_pin', detail: `job.json id ${job.id} is not the pinned job ${pin.job_id}` });
  if (job.branch !== pin.branch) v.push({ check: 'job_pin', detail: `job.json branch ${JSON.stringify(job.branch)} is not the pinned ${JSON.stringify(pin.branch)}` });
  if (job.settings?.verify_full !== pin.verify_full) v.push({ check: 'job_pin', detail: `job.json verify_full ${JSON.stringify(job.settings?.verify_full)} is not the pinned ${JSON.stringify(pin.verify_full)}` });
  return v;
}

/** Why a pin cannot be recorded (the same checks pin() makes), or null. Lets the approval check before it approves. */
export function validatePin(p: JobPin): FactoryError | null {
  if (!BRANCH.test(p.branch)) return factoryError('JOB_PIN_INVALID', 'validation', 'branch is not a valid branch name', [{ field: 'branch', reason: p.branch }]);
  const cmd = parseSimpleCommand(p.verify_full);
  if (!cmd.ok) return factoryError('JOB_PIN_INVALID', 'validation', 'verify_full must be a simple command', [{ field: 'verify_full', reason: cmd.reason }]);
  if (p.install != null && !lockfileInstall(p.install)) return factoryError('JOB_PIN_INVALID', 'validation', 'install must be a lockfile-bound install (npm ci)', [{ field: 'install', reason: p.install }]);
  return null;
}

export class JobPinStore {
  readonly #pool: pg.Pool;
  constructor(pool: pg.Pool) { this.#pool = pool; }

  async pin(p: JobPin, now = new Date()): Promise<{ ok: true } | FactoryError> {
    const bad = validatePin(p);
    if (bad) return bad;
    const r = await this.#pool.query('INSERT INTO df_job_pins (job_id, repo, branch, verify_full, pinned_by, pinned_at, install) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (job_id) DO NOTHING',
      [p.job_id, p.repo, p.branch, p.verify_full, p.pinned_by, now, p.install ?? null]);
    if (r.rowCount === 0) return factoryError('JOB_ALREADY_PINNED', 'conflict', 'the job is already pinned; a change needs a new job', [{ field: 'job_id', reason: p.job_id }]);
    return { ok: true };
  }

  async get(jobId: string): Promise<JobPin | null> {
    const r = await this.#pool.query<JobPin>('SELECT job_id, repo, branch, verify_full, pinned_by, install FROM df_job_pins WHERE job_id = $1', [jobId]);
    return r.rows[0] ?? null;
  }
}
