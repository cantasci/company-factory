// The adapter's own `dl` calls (Deliver Floor is a CLI + files, GAP-020). Deliver Floor stays the owner of delivery state;
// the adapter calls only a short allowlist of `dl` subcommands, as argv (no shell), with:
//  - DELIVER_HEADLESS=1 always: dl refuses every human decision (reseal, unfreeze, abort, retry …, SPK-DF1 F8);
//  - an isolated environment (PATH, HOME, DELIVER_HOME given by the operator; nothing inherited);
//  - the pinned `dl` (sha256 checked before every call);
//  - a timeout well below DF's 2-minute stale-lock takeover (GAP-027, SPK-DF4 F2), with the process group killed on timeout;
//  - for writes: the incident gate, then the repository lease renewed to cover the call and a fenced write record
//    (SPK-INT2 F13): a holder whose lease was taken over is FENCED_OUT before dl runs.
// Exit codes (dl): 7 = seal mismatch (state changed outside dl), 8 = human-only decision refused, 3 = merge conflict.
// Fixes from the independent review (S4 notes, R6/R7/R8): a timed-out dl whose detached child held the output pipes made the
// call hang forever — the pipes are now closed from this side after a grace period; dl runs git in the agent-writable
// repository, so the repository config is checked against the S3 allowlist first (DF_GIT_CONFIG_REFUSED) and dl's git runs
// with hooks and fsmonitor off and no global/system config; the lease is checked again after the call, and a lease lost
// meanwhile is reported (LEASE_LOST_DURING_DL — the write already happened, the caller must re-read the state).
// Calls: board, status, checkpoint, the fixed settings-pin jobset, and `new` with the title and request the person typed and
// approved in the entry flow (D-041; validated by jobTextViolation, passed as argv).
// Stated limit: dl itself runs on the host, outside the sandbox (it is the trusted, pinned tool); what it runs from the
// repository is limited by the checks above, not by a sandbox.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { checkGitConfigListing } from '../../security/git.ts';
import { readFileSync } from 'node:fs';
import { factoryError, type FactoryError } from '../../contract/errors.ts';
import type { LeaseManager } from '../../execution/lease.ts';
import { redact } from '../../security/redact.ts';
import type { ToolGate } from '../../security/runner.ts';
import { SETTINGS_PIN } from './pins.ts';
import { sha256 } from './state.ts';

export interface DlConfig {
  dlPath: string;
  dlSha256: string;
  /** Directories for PATH (bash, jq, git, node). */
  pathDirs: readonly string[];
  home: string;
  deliverHome: string;
  timeoutMs?: number;
}
export interface DlResult { ok: true; exitCode: 0; stdout: string; stderr: string }
export interface WriteContext { executionId: string; repoId: string; holder: string; token: number }

export const DL_TIMEOUT_MS = 90_000;
const PIPE_GRACE_MS = 2_000;
const run = promisify(execFile);
const GIT_HARDENING = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null', GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false',
};
const EXIT: Record<number, [string, string]> = {
  7: ['DF_SEAL_REFUSED', 'Deliver Floor found its state changed outside dl'],
  8: ['DF_HUMAN_ONLY', 'Deliver Floor refused a human decision in a headless call'],
  3: ['DF_MERGE_CONFLICT', 'Deliver Floor reported a merge conflict'],
};
export const JOB_TITLE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/;
export const MAX_REQUEST = 4000;
/** A title and request dl may receive: no option-looking text, no control characters other than newline and tab, bounded. */
export function jobTextViolation(title: string, request: string): string | null {
  if (!JOB_TITLE.test(title)) return 'the job title must be 1-80 letters, digits, spaces, dots, dashes or underscores';
  if (!request.trim()) return 'the request is empty';
  if (request.length > MAX_REQUEST) return `the request is longer than ${MAX_REQUEST} characters`;
  if (/^\s*-/.test(request)) return 'the request may not start with "-"';
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(request)) return 'the request contains control characters';
  return null;
}
/** The fixed jq expression that applies SETTINGS_PIN (the only jobset the adapter sends). */
export const SETTINGS_PIN_EXPR = Object.entries(SETTINGS_PIN).map(([k, v]) => `.settings.${k}=${JSON.stringify(v)}`).join(' | ');

export class DlDriver {
  readonly #cfg: DlConfig;
  readonly #lease: LeaseManager;
  readonly #gate: ToolGate;
  constructor(cfg: DlConfig, lease: LeaseManager, gate: ToolGate) {
    if (cfg.pathDirs.some((d) => !d.startsWith('/') || d.includes(':'))) throw new Error('pathDirs must be absolute and contain no ":"');
    this.#cfg = cfg; this.#lease = lease; this.#gate = gate;
  }

  board(root: string): Promise<DlResult | FactoryError> { return this.#exec(root, ['board']); }
  status(root: string): Promise<DlResult | FactoryError> { return this.#exec(root, ['status']); }
  /** `dl new` for a request the PERSON typed and approved (D-041) — the only free text the driver passes to dl (D-034). */
  newJob(root: string, title: string, request: string, w: WriteContext): Promise<DlResult | FactoryError> {
    const bad = jobTextViolation(title, request);
    if (bad) return Promise.resolve(factoryError('DF_JOB_TEXT_INVALID', 'validation', bad));
    return this.#write(root, ['new', title, request], w);
  }
  checkpoint(root: string, w: WriteContext): Promise<DlResult | FactoryError> { return this.#write(root, ['checkpoint'], w); }
  applySettingsPin(root: string, w: WriteContext): Promise<DlResult | FactoryError> { return this.#write(root, ['jobset', SETTINGS_PIN_EXPR], w); }

  async #write(root: string, args: string[], w: WriteContext): Promise<DlResult | FactoryError> {
    const held = await this.#gate.assertToolsEnabled(w.executionId);
    if (held) return held;
    const ttl = Math.ceil((this.#cfg.timeoutMs ?? DL_TIMEOUT_MS) / 1000) + 30;
    if (!(await this.#lease.renew(w.repoId, w.holder, w.token, ttl)))
      return factoryError('FENCED_OUT', 'conflict', 'the repository lease is no longer held by this holder', [{ field: 'lease', reason: `${w.holder}#${w.token}` }]);
    const fenced = await this.#lease.fencedWrite(w.repoId, w.holder, w.token, `dl ${args[0]}`);
    if (!fenced.ok) return factoryError('FENCED_OUT', 'conflict', 'a newer lease holder exists', [{ field: 'lease', reason: `current token ${fenced.current_token}` }]);
    const config = await this.#gitConfigCheck(root);
    if (config) return config;
    const r = await this.#exec(root, args);
    if (!(await this.#lease.renew(w.repoId, w.holder, w.token, ttl)))
      return factoryError('LEASE_LOST_DURING_DL', 'conflict', `the lease was lost while dl ${args[0]} ran; re-read the Deliver Floor state`, [{ field: 'lease', reason: `${w.holder}#${w.token}` }, { field: 'dl', reason: r.ok ? 'dl succeeded' : r.error.code }]);
    return r;
  }

  /** Repository git config must stay inside the S3 allowlist (read with includes off, as git.ts's preflight does). */
  async #gitConfigCheck(root: string): Promise<FactoryError | null> {
    let listing: string;
    try {
      listing = (await run('/usr/bin/git', ['-C', root, 'config', '--list', '--no-includes', '--show-scope', '--name-only', '-z'],
        { env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, timeout: 15_000 })).stdout;
    } catch (e) {
      return factoryError('DF_GIT_CONFIG_REFUSED', 'authorization', 'the repository git config could not be read', [{ field: 'git', reason: (e as Error).message.slice(0, 300) }]);
    }
    const c = checkGitConfigListing(listing);
    return c.ok ? null : factoryError('DF_GIT_CONFIG_REFUSED', 'authorization', c.reason, c.keys.map((k) => ({ field: k, reason: 'not in the git config allowlist' })));
  }

  #exec(root: string, args: readonly string[]): Promise<DlResult | FactoryError> {
    let digest: string;
    try { digest = sha256(readFileSync(this.#cfg.dlPath)); } catch (e) {
      return Promise.resolve(factoryError('DF_DL_MISSING', 'infrastructure', 'dl not readable', [{ field: 'dlPath', reason: (e as Error).message }]));
    }
    if (digest !== this.#cfg.dlSha256) return Promise.resolve(factoryError('DF_DL_PIN', 'authorization', 'dl differs from the pinned version', [{ field: 'dlPath', reason: digest }]));
    const env = { ...GIT_HARDENING, PATH: this.#cfg.pathDirs.join(':'), HOME: this.#cfg.home, DELIVER_HOME: this.#cfg.deliverHome, DELIVER_HEADLESS: '1', LANG: 'C' };
    return new Promise((resolve) => {
      const child = spawn(this.#cfg.dlPath, ['-C', root, ...args], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '', timedOut = false, settled = false, exitCode: number | null = null;
      const closePipes = () => setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, PIPE_GRACE_MS).unref();
      child.stdout.on('data', (c) => { if (out.length < 1 << 20) out += c; });
      child.stderr.on('data', (c) => { if (err.length < 1 << 20) err += c; });
      const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } closePipes(); }, this.#cfg.timeoutMs ?? DL_TIMEOUT_MS);
      child.on('error', (e) => { if (settled) return; settled = true; clearTimeout(timer); resolve(factoryError('DF_DL_START', 'infrastructure', 'dl could not start', [{ field: 'dl', reason: e.message }], true)); });
      child.on('exit', (c) => { exitCode = c; closePipes(); });   // a child that outlives dl may hold the pipes: do not wait for it
      child.on('close', (closeCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const code = exitCode ?? closeCode;
        const stderr = redact(err).text, stdout = redact(out).text;
        if (timedOut) return resolve(factoryError('DF_TIMEOUT', 'infrastructure', `dl ${args[0]} did not finish in time`, [{ field: 'dl', reason: stderr.slice(-500) }], true));
        if (code === 0) return resolve({ ok: true, exitCode: 0, stdout, stderr });
        const [c, m] = EXIT[code ?? -1] ?? ['DF_REFUSED', `dl ${args[0]} exited ${code}`];
        resolve(factoryError(c, code === 3 ? 'conflict' : 'validation', m, [{ field: `dl ${args[0]}`, reason: stderr.slice(-1000) }]));
      });
    });
  }
}
