// Independent verification (guardrail factory.df.independent_verify, SPK-DF2 F4/F7, GAP-057). Deliver Floor's verify-all
// can pass without running anything (a forged suite-passes.json record, or a kept verify_all after a missing seal). Before
// `closing`/`ship` the adapter therefore runs the job's verify_full itself:
//   1. the job branch head is read from refs/heads/<branch> (never from job.json);
//   2. that commit's files are copied from the object store into a fresh directory (git-tree.ts: no checkout, no filters,
//      no export-ignore), so nothing DF or an agent left in a worktree, and nothing in suite-passes.json, takes part;
//   3. verify_full runs there through the sandboxed Runner (S3), never through a shell: it must be a simple command
//      (words of [A-Za-z0-9_./:@%+,=-], no quotes, variables, globs, redirection or separators) — anything else is refused
//      and needs a human;
//   4. the result is stored append-only and compared with what DF claims in job.json.verify_all.
// Stated difference from DF: DF also fails a run that leaves changes in the worktree; this copy is thrown away, so that
// check is not repeated.
// Dependencies (D-033, GAP-066): when the pin names an install command, it runs first in the same fresh copy and sandbox.
// It must be lockfile-bound (`npm ci`; the lockfile must be in the commit), so the result does not depend on packages on the
// machine or on a resolver choosing newer versions; every verification starts from a fresh copy and a fresh install, so it
// repeats. A failed install is a FAIL (phase 'install'). Registry access goes through the egress proxy and its allowlist.
// Review S4-R1: the branch and verify_full come from the job's pin in the adapter database (job-pin.ts), not from the
// agent-writable job.json; a job.json that disagrees with the pin is refused (VERIFY_PIN_MISMATCH).
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { factoryError, type FactoryError } from '../../contract/errors.ts';
import { redact } from '../../security/redact.ts';
import type { Runner } from '../../security/runner.ts';
import { branchHead, gitDirOf, materializeCommit } from './git-tree.ts';
import { jobPinViolations, lockfileInstall, type JobPin } from './job-pin.ts';
import { parseSimpleCommand } from './simple-command.ts';
import type { DfState } from './state.ts';

export { parseSimpleCommand };

export interface VerifyOutcome {
  result: 'PASS' | 'FAIL';
  head: string;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  /** what job.json.verify_all claimed for this head and command, if anything */
  dfClaim: 'PASS' | 'FAIL' | 'NONE';
  /** DF claims PASS where the independent run failed */
  disagrees: boolean;
  outputTail: string;
  skippedGitlinks: string[];
  /** D-033: the install step, when the pin has one */
  install: { command: string; exitCode: number | null; succeeded: boolean } | null;
  /** which step decided a FAIL */
  failedAt: 'install' | 'verify' | null;
}

export interface VerifyInput {
  state: DfState;
  /** The job's pin from JobPinStore (null = not pinned: refused). */
  pin: JobPin | null;
  /** A Runner for the given workspace (the policy is bound to one workspace). */
  runnerFor: (workspace: string) => Runner;
  executionId: string;
  /** Parent directory for the fresh copy (container backend: a path without ':' or ','). */
  scratchParent: string;
  timeoutMs?: number;
  installTimeoutMs?: number;
  secrets?: readonly string[];
}

export async function independentVerify(i: VerifyInput): Promise<VerifyOutcome | FactoryError> {
  const mismatch = jobPinViolations(i.state.job, i.pin);
  if (mismatch.length) return factoryError('VERIFY_PIN_MISMATCH', 'authorization', 'job.json disagrees with the job pin; nothing was run', mismatch.map((v) => ({ field: v.check, reason: v.detail })));
  const pin = i.pin!;
  const parsed = parseSimpleCommand(pin.verify_full);
  if (!parsed.ok) return factoryError('VERIFY_FULL_REFUSED', 'validation', 'verify_full cannot be run independently; a human decides', [{ field: 'settings.verify_full', reason: parsed.reason }]);
  const command = pin.verify_full;
  let head: string, gitDir: string;
  try { gitDir = gitDirOf(i.state.root); head = await branchHead(gitDir, pin.branch); } catch (e) {
    return factoryError('VERIFY_HEAD_UNKNOWN', 'validation', 'job branch head could not be read', [{ field: 'branch', reason: (e as Error).message }]);
  }
  const dir = mkdtempSync(join(i.scratchParent, 'cf-verify-'));
  try {
    let copy;
    try { copy = await materializeCommit(gitDir, head, dir); } catch (e) {
      return factoryError('VERIFY_TREE_REFUSED', 'validation', 'the job branch head could not be copied safely', [{ field: head, reason: (e as Error).message }]);
    }
    const runner = i.runnerFor(dir);
    const va = i.state.job.verify_all;
    const dfClaim = va && va.head === head && va.command === command && (va.result === 'PASS' || va.result === 'FAIL') ? va.result : 'NONE';
    const tailOf = (out: string) => redact(out.slice(-4000), { secrets: i.secrets ?? [] }).text;
    let install: VerifyOutcome['install'] = null;
    if (pin.install != null) {
      const spec = lockfileInstall(pin.install);
      const installCmd = parseSimpleCommand(pin.install);
      if (!spec || !installCmd.ok) return factoryError('VERIFY_INSTALL_REFUSED', 'validation', 'the pinned install is not a lockfile-bound install', [{ field: 'install', reason: pin.install }]);
      if (!spec.lockfiles.some((f) => existsSync(join(dir, f)))) {
        return { result: 'FAIL', head, command, exitCode: null, timedOut: false, dfClaim, disagrees: dfClaim === 'PASS', outputTail: `no lockfile (${spec.lockfiles.join(' or ')}) in ${head}`,
          skippedGitlinks: copy.skippedGitlinks, install: { command: pin.install, exitCode: null, succeeded: false }, failedAt: 'install' };
      }
      const ir = await runner.run(installCmd.command, { executionId: i.executionId, timeoutMs: i.installTimeoutMs ?? 15 * 60_000 });
      if (!ir.ok) return ir;
      install = { command: pin.install, exitCode: ir.result.exitCode, succeeded: ir.result.succeeded };
      if (!ir.result.succeeded) {
        return { result: 'FAIL', head, command, exitCode: ir.result.exitCode, timedOut: ir.result.timedOut, dfClaim, disagrees: dfClaim === 'PASS',
          outputTail: tailOf(ir.result.stdout + ir.result.stderr), skippedGitlinks: copy.skippedGitlinks, install, failedAt: 'install' };
      }
    }
    const r = await runner.run(parsed.command, { executionId: i.executionId, timeoutMs: i.timeoutMs ?? 30 * 60_000 });
    if (!r.ok) return r;
    const result = r.result.succeeded ? 'PASS' : 'FAIL';
    return { result, head, command, exitCode: r.result.exitCode, timedOut: r.result.timedOut, dfClaim, disagrees: dfClaim === 'PASS' && result === 'FAIL',
      outputTail: tailOf(r.result.stdout + r.result.stderr), skippedGitlinks: copy.skippedGitlinks, install, failedAt: result === 'FAIL' ? 'verify' : null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Append-only record of independent runs (migration 004). A closing/ship check asks for a PASS on the current head. */
export class VerificationStore {
  readonly #pool: pg.Pool;
  constructor(pool: pg.Pool) { this.#pool = pool; }

  async record(jobId: string, branch: string, o: VerifyOutcome, now = new Date()): Promise<number> {
    const r = await this.#pool.query<{ seq: number }>(
      `INSERT INTO df_verifications (job_id, branch, head, command, result, exit_code, df_claim, detail, at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING seq`,
      [jobId, branch, o.head, o.command, o.result, o.exitCode, o.dfClaim,
        JSON.stringify({ timed_out: o.timedOut, disagrees: o.disagrees, output_tail: o.outputTail.replaceAll('\u0000', '␀'), skipped_gitlinks: o.skippedGitlinks, install: o.install, failed_at: o.failedAt }), now]);
    return Number(r.rows[0]!.seq);
  }

  /** True only if the latest independent run for this job, head and command passed. */
  async passedAt(jobId: string, head: string, command: string): Promise<boolean> {
    const r = await this.#pool.query<{ result: string }>(
      'SELECT result FROM df_verifications WHERE job_id = $1 AND head = $2 AND command = $3 ORDER BY seq DESC LIMIT 1', [jobId, head, command]);
    return r.rows[0]?.result === 'PASS';
  }
}
