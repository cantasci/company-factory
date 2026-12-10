// Command policy (V2.1 §33.4): executable + argv only, never a shell (guardrail factory.command.shell_allowed = false).
// Promoted from SPK-INT3 (command.mjs). Fixes found while promoting (S3 notes): allowlist lookups use own properties only
// (the prototype accepted `git constructor`), path arguments must be relative and are re-checked against the workspace,
// git pathspec magic (':…') is refused, and the argv that runs is built here from the validated parts plus the
// executable's fixed arguments (e.g. git's -c hardening, see git.ts).
import { realpathSync, existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { resolveInWorkspace } from './workspace.ts';

export type OptionRule = string | RegExp;
interface SpecBase {
  /** Absolute path of the executable (on the host, or inside the image for the container backend). */
  path: string;
  /** Pinned real path (host backend only); filled in by definePolicy. */
  realpath?: string;
  /** Environment set by the executable's builder (e.g. gitSpec); applied before the runner-owned variables. */
  env?: Readonly<Record<string, string>>;
}
export interface SubcommandsSpec extends SpecBase {
  kind: 'subcommands';
  subcommands: Readonly<Record<string, readonly OptionRule[]>>;
  /** Arguments put before the subcommand (e.g. git -c overrides). */
  fixedArgs?: readonly string[];
  /** Arguments put right after a given subcommand (e.g. diff --no-ext-diff). */
  subcommandArgs?: Readonly<Record<string, readonly string[]>>;
  /** A preflight the runner performs before every run (git: repository config allowlist, see git.ts). */
  configCheck?: 'git';
}
export interface ScriptSpec extends SpecBase {
  kind: 'script';
  extensions: readonly string[];
}
export type ExecutableSpec = SubcommandsSpec | ScriptSpec;

export interface ContainerSpec {
  /** Image pinned by digest: name@sha256:<64 hex>. */
  image: string;
  /** An internal Docker network (checked by the runner) or 'none'. */
  network: string;
  uid: number;
  memory: string;
  cpus: number;
  pids: number;
  tmpSize: string;
  readOnlyMounts?: readonly (readonly [host: string, inside: string])[];
}
export interface CommandPolicy {
  workspace: string;
  tmp?: string;
  executables: Readonly<Record<string, ExecutableSpec>>;
  env?: Readonly<Record<string, string>>;
  container?: ContainerSpec;
  /** Seatbelt backend: the only local port the sandbox may connect to (the egress proxy). */
  proxyPort?: number;
  /** Seatbelt backend: directories that may not be read. */
  denyRead?: readonly string[];
}
export interface Command { executable: string; args?: readonly string[] }
export type ArgvCheck = { ok: true; spec: ExecutableSpec; argv: string[] } | { ok: false; reason: string };

const deny = (reason: string): ArgvCheck => ({ ok: false, reason });
const own = <T>(rec: Readonly<Record<string, T>>, key: unknown): T | undefined =>
  typeof key === 'string' && Object.hasOwn(rec, key) ? rec[key] : undefined;

// Variables the runner owns, and variables that load code into the started program. The policy may not set them.
const RUNNER_OWNED = new Set(['PATH', 'HOME', 'LANG', 'TMPDIR']);
const CODE_LOADING = [/^LD_/, /^DYLD_/, /^GIT_/, /^NODE_OPTIONS$/, /^NODE_PATH$/, /^BASH_ENV$/, /^ENV$/, /^PYTHON(STARTUP|PATH|HOME)$/, /^PERL5(OPT|LIB)$/, /^RUBYOPT$/, /^JAVA_TOOL_OPTIONS$/];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DIGEST_IMAGE = /^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;
const SIZE = /^[1-9][0-9]*[kmg]$/;
const MOUNT_PATH = /^\/[^:,\0]*$/;

export class PolicyError extends Error {
  readonly field: string;
  constructor(field: string, reason: string) { super(`${field}: ${reason}`); this.name = 'PolicyError'; this.field = field; }
}

/** Validate and freeze a policy (throws PolicyError). Host executables are pinned by real path; container ones by the image digest. */
export function definePolicy(input: CommandPolicy): CommandPolicy {
  if (!existsSync(input.workspace)) throw new PolicyError('workspace', 'does not exist');
  const workspace = realpathSync(input.workspace);
  for (const [k, v] of Object.entries(input.env ?? {})) {
    if (!ENV_NAME.test(k) || v.includes('\0')) throw new PolicyError(`env.${k}`, 'invalid name or value');
    if (RUNNER_OWNED.has(k) || CODE_LOADING.some((re) => re.test(k))) throw new PolicyError(`env.${k}`, 'reserved or code-loading variable');
  }
  const executables: Record<string, ExecutableSpec> = {};
  for (const [name, spec] of Object.entries(input.executables)) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new PolicyError(`executables.${name}`, 'invalid name');
    if (!isAbsolute(spec.path)) throw new PolicyError(`executables.${name}.path`, 'must be absolute');
    if (spec.kind !== 'subcommands' && spec.kind !== 'script') throw new PolicyError(`executables.${name}.kind`, 'unknown kind');
    if (input.container) executables[name] = Object.freeze({ ...spec });
    else {
      if (!existsSync(spec.path)) throw new PolicyError(`executables.${name}.path`, 'not found');
      executables[name] = Object.freeze({ ...spec, realpath: realpathSync(spec.path) });
    }
  }
  const c = input.container;
  if (c) {
    if (!DIGEST_IMAGE.test(c.image)) throw new PolicyError('container.image', 'must be pinned by digest (name@sha256:…)');
    if (['host', 'bridge', 'default'].includes(c.network) || c.network.startsWith('container:')) throw new PolicyError('container.network', 'must be an internal network or none');
    if (!Number.isInteger(c.uid) || c.uid <= 0) throw new PolicyError('container.uid', 'must be a non-root uid');
    if (!SIZE.test(c.memory) || !SIZE.test(c.tmpSize)) throw new PolicyError('container.memory', 'size like 128m expected');
    if (!(c.cpus > 0) || !Number.isInteger(c.pids) || c.pids <= 0) throw new PolicyError('container.cpus', 'positive limits expected');
    if (!MOUNT_PATH.test(workspace)) throw new PolicyError('workspace', "path may not contain ':' or ',' (mount syntax)");
    for (const [host, inside] of c.readOnlyMounts ?? []) {
      if (!MOUNT_PATH.test(host) || !MOUNT_PATH.test(inside) || inside === '/workspace' || inside.startsWith('/workspace/')) throw new PolicyError('container.readOnlyMounts', `bad mount ${host}:${inside}`);
    }
  }
  return Object.freeze({ ...input, workspace, executables: Object.freeze(executables), env: Object.freeze({ ...input.env }) });
}

function checkPathArg(policy: CommandPolicy, a: string): string | null {
  if (isAbsolute(a)) return 'absolute paths are not allowed; use a path relative to the workspace';
  if (a.startsWith(':')) return 'pathspec magic is not allowed';
  const r = resolveInWorkspace(policy.workspace, a);
  return r.ok ? null : r.reason;
}

/** Check a command against the policy; on success return the argv that will run (fixed arguments included). */
export function validateArgv(policy: CommandPolicy, cmd: Command): ArgvCheck {
  const spec = own(policy.executables, cmd?.executable);
  if (!spec) return deny(`executable not allowed: ${String(cmd?.executable)}`);
  if (!policy.container && (!existsSync(spec.path) || realpathSync(spec.path) !== spec.realpath)) return deny('executable path changed');
  const args = cmd.args ?? [];
  if (!Array.isArray(args) || args.length > 64) return deny('bad argv');
  if (args.some((a) => typeof a !== 'string' || a.includes('\0') || a.length > 4096)) return deny('bad argument');
  if (spec.kind === 'subcommands') {
    const sub = args[0];
    const allowed = own(spec.subcommands, sub);
    if (!allowed || sub === undefined) return deny(`subcommand not allowed: ${String(sub)}`); // also refuses global options (-c, -C) before it
    let afterDashDash = false;
    for (const a of args.slice(1)) {
      if (afterDashDash) { const why = checkPathArg(policy, a); if (why) return deny(`path ${a}: ${why}`); continue; }
      if (a === '--') { afterDashDash = true; continue; }
      if (!allowed.some((o) => (o instanceof RegExp ? o.test(a) : o === a))) return deny(`option not allowed for ${sub}: ${a}`);
    }
    return { ok: true, spec, argv: [...(spec.fixedArgs ?? []), sub, ...(own(spec.subcommandArgs ?? {}, sub) ?? []), ...args.slice(1)] };
  }
  // Script kind: the script must be a workspace file; the arguments after it are the script's own business and are not
  // checked (they may name any path). The sandbox, not this check, is the boundary for what the script can touch.
  const script = args[0];
  if (!script || script.startsWith('-')) return deny('interpreter options are not allowed');
  if (!spec.extensions.some((e) => script.endsWith(e))) return deny('not a script');
  const why = checkPathArg(policy, script);
  return why ? deny(`script ${why}`) : { ok: true, spec, argv: [...args] };
}
