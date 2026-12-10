// Read-only view of a Deliver Floor job (SPK-DF1 F1, F4): .work/ACTIVE, .work/<job>/job.json and board.json with their seals.
// The adapter never writes these files; Deliver Floor changes only through `dl` (dl.ts).
// Seal rules (guardrail factory.df.seal_presence_check, SPK-DF2 F6): DF's own check passes when a seal file is MISSING;
// here a missing seal is tampering. job.json is sealed from creation; board.json once work has started (DF seals it from
// the executing phase on). A seal is the sha256 hex of the file's bytes (checked against a real `dl` seal in the tests).
// DF writes a file and then its seal: a mismatch can be a write in progress, so a mismatch is read again a few times.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const PRE_WORK_PHASES = new Set(['intake', 'shaping', 'readiness', 'awaiting_clarification', 'planning', 'awaiting_plan_approval']);
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface DfJob {
  id: string;
  phase: string;
  branch: string;
  settings: Record<string, unknown>;
  verify_all: { result?: string; head?: string; command?: string } | null;
  [k: string]: unknown;
}
export type SealState = 'ok' | 'missing' | 'mismatch' | 'not_required';
export interface DfState {
  root: string;
  jobId: string;
  jobDir: string;
  job: DfJob;
  board: { cards?: unknown[] } & Record<string, unknown>;
  seals: { job: SealState; board: SealState };
}

export class DfStateError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(`${code}: ${message}`); this.name = 'DfStateError'; this.code = code; }
}

export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** Read a regular file that must not be a symlink (a link could point the reader at another job's or another repo's state).
 * Opened with O_NOFOLLOW and checked on the open descriptor, so a swap to a symlink between check and read is refused
 * (review S4-R11); the bytes that are hashed are the bytes that are parsed. */
export function readRegular(path: string): Buffer | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw new DfStateError('DF_SYMLINK', `${path} is a symlink`);
    throw new DfStateError('DF_UNREADABLE', `${path}: ${code}`);
  }
  try {
    if (!fstatSync(fd).isFile()) throw new DfStateError('DF_NOT_A_FILE', `${path} is not a regular file`);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
function readDir(path: string): void {
  let st;
  try { st = lstatSync(path); } catch { throw new DfStateError('DF_NO_JOB', `${path} does not exist`); }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new DfStateError('DF_SYMLINK', `${path} is not a real directory`);
}

function sealOf(dir: string, name: string, content: Buffer): Exclude<SealState, 'not_required'> {
  const seal = readRegular(join(dir, `.seal-${name}`));
  if (seal === null) return 'missing';
  return seal.toString('utf8').trim() === sha256(content) ? 'ok' : 'mismatch';
}

function readOnce(root: string): DfState {
  readDir(join(root, '.work'));
  const active = readRegular(join(root, '.work', 'ACTIVE'));
  if (active === null) throw new DfStateError('DF_NO_ACTIVE_JOB', 'no .work/ACTIVE');
  const jobId = active.toString('utf8').trim();
  if (!JOB_ID.test(jobId)) throw new DfStateError('DF_BAD_JOB_ID', JSON.stringify(jobId.slice(0, 80)));
  const jobDir = join(root, '.work', jobId);
  readDir(jobDir);
  const jobRaw = readRegular(join(jobDir, 'job.json'));
  const boardRaw = readRegular(join(jobDir, 'board.json'));
  if (jobRaw === null || boardRaw === null) throw new DfStateError('DF_NO_JOB', `job.json or board.json missing in ${jobDir}`);
  let job: DfJob, board: DfState['board'];
  try { job = JSON.parse(jobRaw.toString('utf8')); board = JSON.parse(boardRaw.toString('utf8')); } catch (e) {
    throw new DfStateError('DF_BAD_JSON', (e as Error).message);
  }
  // Review S4-R10: any shape other than the expected objects is a refusal, never a crash.
  if (!job || typeof job !== 'object' || Array.isArray(job) || !board || typeof board !== 'object' || Array.isArray(board))
    throw new DfStateError('DF_BAD_JOB', 'job.json or board.json is not an object');
  if (job.id !== jobId || typeof job.phase !== 'string' || typeof job.branch !== 'string') throw new DfStateError('DF_BAD_JOB', `job.json id/phase/branch do not match ${jobId}`);
  if (job.settings === null || typeof job.settings !== 'object' || Array.isArray(job.settings)) throw new DfStateError('DF_BAD_JOB', 'job.json settings is not an object');
  const boardSealed = !PRE_WORK_PHASES.has(job.phase);
  return {
    root, jobId, jobDir, job, board,
    seals: { job: sealOf(jobDir, 'job.json', jobRaw), board: boardSealed ? sealOf(jobDir, 'board.json', boardRaw) : 'not_required' },
  };
}

/** Read the active job. A seal mismatch is re-read (attempts × delayMs) before it is reported. */
export async function readDfState(root: string, o: { attempts?: number; delayMs?: number } = {}): Promise<DfState> {
  const attempts = o.attempts ?? 5, delayMs = o.delayMs ?? 200;
  let s = readOnce(root);
  for (let i = 1; i < attempts && (s.seals.job === 'mismatch' || s.seals.board === 'mismatch'); i++) {
    await sleep(delayMs);
    s = readOnce(root);
  }
  return s;
}

export interface Violation { check: string; detail: string }

/** Seal presence + integrity (factory.df.seal_presence_check). */
export function sealViolations(s: DfState): Violation[] {
  const v: Violation[] = [];
  for (const [file, state] of [['job.json', s.seals.job], ['board.json', s.seals.board]] as const) {
    if (state === 'missing') v.push({ check: 'seal_presence', detail: `${file}: seal file missing (Deliver Floor would accept this; the adapter does not)` });
    if (state === 'mismatch') v.push({ check: 'seal_integrity', detail: `${file}: content does not match its seal (changed outside dl)` });
  }
  return v;
}
