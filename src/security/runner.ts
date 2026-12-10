// Sandboxed command runner (V2.1 §33.2, §33.4, §33.7). Promoted from SPK-INT3 (Seatbelt run 12/12, container run 8/8).
// Order of checks for every command:
//   1. module flag factory.sandbox.enforced — off means execution is refused (never "run unsandboxed");
//   2. the incident gate — no new tool call while the execution is held or paused (§33.7 step 1);
//   3. the argv policy (argv.ts) — the argv that runs is the one validate built;
//   4. container backend: the network must be internal; git: the repository config preflight (git.ts);
//   5. run with a timeout, an output limit and process-tree termination; abortExecution() cancels running commands (§33.7 step 2).
// Backends: 'container' (Docker; the product backend: cgroup CPU/memory/pids limits, read-only root, no capabilities) and
// 'seatbelt' (macOS sandbox-exec; no CPU/memory/pids limits — SPK-INT3 L2). Chosen by the setting factory.sandbox.backend.
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { factoryError, type FactoryError } from '../contract/errors.ts';
import { isEnabled, valueOf, type ResolvedFlags } from '../flags/flags.ts';
import { validateArgv, type Command, type CommandPolicy, type ExecutableSpec } from './argv.ts';
import { GIT_CONFIG_CHECK_ARGS, checkGitConfigListing } from './git.ts';
import { redact } from './redact.ts';

const run = promisify(execFile);
export type Backend = 'container' | 'seatbelt';

export interface RunOptions {
  executionId: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}
export interface ProcessResult {
  /** exit code 0, not timed out, not truncated, not aborted */
  succeeded: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  aborted: boolean;
  backend: Backend;
  /** container backend: the container's name (it is removed when the command ends) */
  container?: string;
}
export type RunOutcome = { ok: true; result: ProcessResult } | FactoryError;

/** The incident gate (incident.ts SafetyStore implements it). */
export interface ToolGate { assertToolsEnabled(executionId: string): Promise<FactoryError | null> }

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // V2.1 §33.4 example: max_output_bytes 10485760
const DOCKER_GRACE_MS = 10_000;
/** After the process exits, how long to wait for its output pipes to close (a background child may hold them). */
const EXIT_GRACE_MS = 2_000;

/**
 * Seatbelt profile. Review R1: the first version allowed every read except listed directories. Now file contents under the
 * user's home are unreadable except the workspace, tmp and the executables' install prefixes (metadata stays readable:
 * node lstat()s parent directories), and the mDNS resolver service cannot be looked up (no DNS names leave through it).
 * Stated limits: other mach services and reads outside the home stay allowed (allow-default profile); the container
 * backend is the product backend.
 */
export function seatbeltProfile(o: { workspace: string; tmp: string; home: string; readable?: readonly string[]; proxyPort?: number | undefined; denyRead?: readonly string[] | undefined }): string {
  const q = (s: string) => JSON.stringify(s);
  return [
    '(version 1)',
    '(allow default)',
    '(deny network-outbound)',
    o.proxyPort ? `(allow network-outbound (remote ip "localhost:${o.proxyPort}"))` : '',
    `(deny file-write* (require-not (require-any (subpath ${q(o.workspace)}) (subpath ${q(o.tmp)}) (literal "/dev/null") (literal "/dev/dtracehelper") (regex #"^/dev/tty"))))`,
    `(deny file-read-data (subpath ${q(o.home)}))`,
    ...[o.workspace, o.tmp, ...(o.readable ?? [])].map((d) => `(allow file-read-data (subpath ${q(d)}))`),
    '(deny mach-lookup (global-name "com.apple.mDNSResponder") (global-name "com.apple.mDNSResponderHelper"))',
    ...(o.denyRead ?? []).map((d) => `(deny file-read* (subpath ${q(d)}))`),
  ].filter(Boolean).join('\n');
}

/** `docker run` argv for one command (no shell: the executable is the entrypoint). Exported for tests. */
export function containerRunArgv(policy: CommandPolicy, spec: ExecutableSpec, argv: readonly string[], name: string): string[] {
  const c = policy.container;
  if (!c) throw new Error('policy has no container section');
  const env: Record<string, string> = { ...policy.env, ...spec.env, HOME: '/workspace', LANG: 'C', TMPDIR: '/tmp', PATH: '/usr/local/bin:/usr/bin:/bin' };
  return ['run', '--rm', '--name', name,
    '--read-only', '--tmpfs', `/tmp:rw,size=${c.tmpSize},noexec,nosuid,nodev`,
    '--user', `${c.uid}:${c.uid}`, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', String(c.pids), '--memory', c.memory, '--memory-swap', c.memory, '--cpus', String(c.cpus),
    '--network', c.network, '--workdir', '/workspace', '-v', `${policy.workspace}:/workspace:rw`,
    ...(c.readOnlyMounts ?? []).flatMap(([host, inside]) => ['-v', `${host}:${inside}:ro`]),
    ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
    // The image's own entrypoint (node:22-alpine ships a /bin/sh script) would put a shell in front of the command (SPK-INT3 F11).
    '--entrypoint', spec.path, c.image, ...argv];
}

export class Runner {
  readonly backend: Backend;
  readonly #policy: CommandPolicy;
  readonly #flags: ResolvedFlags;
  readonly #gate: ToolGate;
  readonly #active = new Map<string, Set<() => void>>();
  #networkOk = false;
  /** One command at a time per workspace (review R9: a concurrent command could rewrite .git/config between the git
   * preflight and the git call). Parallel work uses separate workspaces, each with its own Runner. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(o: { policy: CommandPolicy; flags: ResolvedFlags; gate: ToolGate }) {
    this.#policy = o.policy;
    this.#flags = o.flags;
    this.#gate = o.gate;
    this.backend = valueOf(o.flags, 'factory.sandbox.backend') as Backend;
    if (this.backend === 'container' && !o.policy.container) throw new Error('factory.sandbox.backend=container needs policy.container');
    if (this.backend === 'seatbelt' && (o.policy.container || process.platform !== 'darwin')) throw new Error('factory.sandbox.backend=seatbelt needs macOS and a policy without a container section');
  }

  async run(cmd: Command, o: RunOptions): Promise<RunOutcome> {
    if (!isEnabled(this.#flags, 'factory.sandbox.enforced')) return factoryError('SANDBOX_DISABLED', 'authorization', 'command execution is refused: factory.sandbox.enforced is off');
    // Review R8: the cancel token exists from the first moment, so abortExecution() also stops a command that is still
    // waiting (queue, network check, git preflight) and has not been spawned yet.
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    const set = this.#active.get(o.executionId) ?? new Set<() => void>();
    this.#active.set(o.executionId, set.add(abort));
    if (o.signal?.aborted) abort(); else o.signal?.addEventListener('abort', abort, { once: true });
    const turn = this.#queue.then(() => this.#run(cmd, o, ctl.signal));
    this.#queue = turn.catch(() => {});
    try { return await turn; } finally {
      o.signal?.removeEventListener('abort', abort);
      set.delete(abort);
      if (set.size === 0) this.#active.delete(o.executionId);
    }
  }

  async #run(cmd: Command, o: RunOptions, signal: AbortSignal): Promise<RunOutcome> {
    const abortedBeforeStart = () => factoryError('COMMAND_ABORTED', 'conflict', 'command cancelled before it started');
    const held = await this.#gate.assertToolsEnabled(o.executionId);
    if (held) return held;
    const v = validateArgv(this.#policy, cmd);
    if (!v.ok) return factoryError('COMMAND_DENIED', 'authorization', 'command refused by the command policy', [{ field: 'command', reason: v.reason }]);
    if (this.backend === 'container') { const n = await this.#checkNetwork(); if (n) return n; }
    if (signal.aborted) return abortedBeforeStart();
    if (v.spec.kind === 'subcommands' && v.spec.configCheck === 'git') {
      const pre = await this.#exec(v.spec, GIT_CONFIG_CHECK_ARGS, { ...o, timeoutMs: 15_000, maxOutputBytes: 1 << 20 }, signal);
      if ('error' in pre) return pre;
      if (pre.aborted) return abortedBeforeStart();
      if (!pre.succeeded) return factoryError('GIT_CONFIG_CHECK_FAILED', 'infrastructure', 'could not read the repository git config', [{ field: 'git', reason: redact(`exit ${pre.exitCode} signal ${pre.signal} timedOut ${pre.timedOut} aborted ${pre.aborted}: ${pre.stderr.slice(0, 400)}`).text }], pre.timedOut);
      const c = checkGitConfigListing(pre.stdout);
      if (!c.ok) return factoryError('GIT_CONFIG_REFUSED', 'authorization', c.reason, c.keys.map((k) => ({ field: k, reason: 'not in the git config allowlist' })));
    }
    // Review R8: the gate is checked again right before the command starts (an incident may have been raised meanwhile).
    const heldNow = await this.#gate.assertToolsEnabled(o.executionId);
    if (heldNow) return heldNow;
    if (signal.aborted) return abortedBeforeStart();
    const r = await this.#exec(v.spec, v.argv, o, signal);
    return 'error' in r ? r : { ok: true, result: r };
  }

  /** Cancel every running command of an execution (incident response, V2.1 §33.7 step 2). Returns how many were cancelled. */
  abortExecution(executionId: string): number {
    const set = this.#active.get(executionId);
    if (!set) return 0;
    for (const abort of set) abort();
    return set.size;
  }

  async #checkNetwork(): Promise<FactoryError | null> {
    const net = this.#policy.container!.network;
    if (this.#networkOk || net === 'none') return null;
    try {
      const internal = (await run('docker', ['network', 'inspect', '-f', '{{.Internal}}', net])).stdout.trim();
      if (internal !== 'true') return factoryError('NETWORK_NOT_INTERNAL', 'authorization', `container network ${net} is not internal`, [{ field: 'container.network', reason: `Internal=${internal}` }]);
    } catch (e) {
      return factoryError('SANDBOX_UNAVAILABLE', 'infrastructure', 'docker network inspect failed', [{ field: 'container.network', reason: String((e as Error).message).slice(0, 300) }], true);
    }
    this.#networkOk = true;
    return null;
  }

  #exec(spec: ExecutableSpec, argv: readonly string[], o: RunOptions, signal: AbortSignal): Promise<ProcessResult | FactoryError> {
    const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxOut = o.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    let child: ChildProcess, kill: () => void, container: string | undefined;
    if (this.backend === 'container') {
      container = `cf-run-${randomBytes(6).toString('hex')}`;
      const name = container;
      child = spawn('docker', containerRunArgv(this.#policy, spec, argv, name), { stdio: ['ignore', 'pipe', 'pipe'] });
      kill = () => {
        execFile('docker', ['kill', name], () => {});
        // If the daemon does not answer, stop waiting for the CLI.
        setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, DOCKER_GRACE_MS).unref();
      };
    } else {
      const ws = this.#policy.workspace, tmp = realpathSync(this.#policy.tmp ?? tmpdir());
      const env = { ...this.#policy.env, ...spec.env, PATH: '/usr/bin:/bin', HOME: ws, LANG: 'C', TMPDIR: tmp };
      const readable = Object.values(this.#policy.executables).map((e) => dirname(dirname(e.realpath!)));
      const profile = seatbeltProfile({ workspace: ws, tmp, home: realpathSync(homedir()), readable, proxyPort: this.#policy.proxyPort, denyRead: this.#policy.denyRead });
      child = spawn('/usr/bin/sandbox-exec', ['-p', profile, spec.realpath!, ...argv], { cwd: ws, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      kill = () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* group already gone */ } };
    }
    return new Promise((resolve) => {
      const out: Buffer[] = [], err: Buffer[] = [];
      let size = 0, truncated = false, timedOut = false, aborted = false, killed = false, spawnError: Error | null = null;
      const killOnce = () => { if (!killed) { killed = true; kill(); } };
      const take = (sink: Buffer[], chunk: Buffer) => {
        if (truncated) return;
        const room = maxOut - size;
        if (chunk.length > room) { chunk = chunk.subarray(0, Math.max(0, room)); truncated = true; killOnce(); }
        sink.push(chunk); size += chunk.length;
      };
      child.stdout!.on('data', (c: Buffer) => take(out, c));
      child.stderr!.on('data', (c: Buffer) => take(err, c));
      const timer = setTimeout(() => { timedOut = true; killOnce(); }, timeoutMs);
      const onAbort = () => { aborted = true; killOnce(); };
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
      let settled = false, exit: { code: number | null; signal: NodeJS.Signals | null } | null = null, grace: NodeJS.Timeout | undefined;
      const settle = (): boolean => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        clearTimeout(grace);
        signal.removeEventListener('abort', onAbort);
        return true;
      };
      const unavailable = (e: Error) => factoryError('SANDBOX_UNAVAILABLE', 'infrastructure', `could not start the ${this.backend} sandbox`, [{ field: 'backend', reason: e.message }], true);
      child.on('error', (e) => {
        spawnError = e;
        if (child.pid === undefined && settle()) resolve(unavailable(e)); // never started: 'close' may not follow
      });
      // Review R10: a child left running in the background can hold the output pipes open, so 'close' would wait for it
      // (and a finished command would be reported as timed out). On 'exit' the timeout stops; after a short grace the
      // pipes are closed from this side.
      child.on('exit', (code, sig) => {
        exit = { code, signal: sig };
        clearTimeout(timer);
        grace = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); }, EXIT_GRACE_MS);
      });
      child.on('close', (closeCode, closeSignal) => {
        if (!settle()) return;
        const code = exit ? exit.code : closeCode, sig = exit ? exit.signal : closeSignal;
        if (this.backend === 'seatbelt') kill(); // process-tree termination: nothing of the group outlives the command
        else execFile('docker', ['rm', '-f', container!], () => {}); // normally already gone (--rm)
        if (spawnError) { resolve(unavailable(spawnError)); return; }
        resolve({
          succeeded: code === 0 && !timedOut && !truncated && !aborted, exitCode: code, signal: sig, timedOut, truncated, aborted,
          stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), backend: this.backend,
          ...(container ? { container } : {}),
        });
      });
    });
  }
}
