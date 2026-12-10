// SPK-INT3 — argv command policy + sandboxed runner (V2.1 §33.2, §33.4). macOS Seatbelt (`sandbox-exec`) is the local
// stand-in for the container; the policy layer is the same for both. No shell is ever used: executable + argv only.
import { spawn } from 'node:child_process';
import { realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolveInWorkspace } from './workspace.mjs';

const deny = (reason) => ({ ok: false, reason });

export function validateArgv(policy, cmd) {
  const spec = policy.executables[cmd?.executable];
  if (!spec) return deny(`executable not allowed: ${cmd?.executable}`);
  // Host executables are pinned by real path; in-container executables are pinned by the image digest instead.
  if (!policy.container && (!existsSync(spec.path) || realpathSync(spec.path) !== spec.realpath)) return deny('executable path changed');
  const args = cmd.args ?? [];
  if (!Array.isArray(args) || args.length > 64) return deny('bad argv');
  if (args.some((a) => typeof a !== 'string' || a.includes('\0') || a.length > 4096)) return deny('bad argument');
  if (spec.kind === 'subcommands') {
    const sub = spec.subcommands[args[0]];
    if (!sub) return deny(`subcommand not allowed: ${args[0]}`);   // also rejects global options such as -c / -C before it
    let afterDashDash = false;
    for (const a of args.slice(1)) {
      if (afterDashDash) { const r = resolveInWorkspace(policy.workspace, a); if (!r.ok) return deny(`path ${a}: ${r.reason}`); continue; }
      if (a === '--') { afterDashDash = true; continue; }
      if (!sub.some((o) => (o instanceof RegExp ? o.test(a) : o === a))) return deny(`option not allowed for ${args[0]}: ${a}`);
    }
    return { ok: true };
  }
  if (spec.kind === 'script') {
    if (!args[0] || args[0].startsWith('-')) return deny('interpreter options are not allowed');
    if (!/\.(mjs|js)$/.test(args[0])) return deny('not a script');
    const r = resolveInWorkspace(policy.workspace, args[0]);
    return r.ok ? { ok: true } : deny(`script ${r.reason}`);
  }
  return deny('unknown executable kind');
}

export function seatbeltProfile({ workspace, tmp, proxyPort, denyRead = [] }) {
  const q = (s) => JSON.stringify(s);
  return `(version 1)
(allow default)
(deny network-outbound)
${proxyPort ? `(allow network-outbound (remote ip "localhost:${proxyPort}"))` : ''}
(deny file-write* (require-not (require-any (subpath ${q(workspace)}) (subpath ${q(tmp)}) (literal "/dev/null") (literal "/dev/dtracehelper") (regex #"^/dev/tty"))))
${denyRead.map((d) => `(deny file-read* (subpath ${q(d)}))`).join('\n')}`;
}

/** Run an allowed command inside the sandbox. Returns { ok, exitCode, signal, stdout, stderr, timedOut, truncated } */
export function runCommand(policy, cmd, { timeoutMs = 10_000, maxOutputBytes = 1 << 20, extraEnv = {} } = {}) {
  const v = validateArgv(policy, cmd);
  if (!v.ok) return Promise.resolve({ ok: false, denied: true, reason: v.reason });
  const spec = policy.executables[cmd.executable];
  const ws = realpathSync(policy.workspace);
  const tmp = realpathSync(policy.tmp ?? tmpdir());
  const env = { PATH: '/usr/bin:/bin', HOME: ws, LANG: 'C', TMPDIR: tmp, ...policy.env, ...extraEnv }; // isolated environment
  const profile = seatbeltProfile({ workspace: ws, tmp, proxyPort: policy.proxyPort, denyRead: policy.denyRead });
  return new Promise((resolve) => {
    const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, spec.realpath, ...(cmd.args ?? [])], { cwd: ws, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = Buffer.alloc(0), err = Buffer.alloc(0), truncated = false, timedOut = false;
    const killTree = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
    const room = () => maxOutputBytes - out.length - err.length;
    const take = (which, chunk) => {
      if (truncated) return;
      if (chunk.length > room()) { chunk = chunk.subarray(0, Math.max(0, room())); truncated = true; killTree(); }
      if (which === 'out') out = Buffer.concat([out, chunk]); else err = Buffer.concat([err, chunk]);
    };
    child.stdout.on('data', (c) => take('out', c));
    child.stderr.on('data', (c) => take('err', c));
    const timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      killTree(); // process-tree termination: nothing of the group survives the command
      resolve({ ok: !timedOut && !truncated && code === 0, exitCode: code, signal, stdout: out.toString(), stderr: err.toString(), timedOut, truncated, pgid: child.pid });
    });
  });
}

export function makePolicy({ workspace, tmp, proxyPort, denyRead = [] }) {
  const git = '/usr/bin/git';
  return {
    workspace, tmp, proxyPort, denyRead, env: {},
    executables: {
      git: { kind: 'subcommands', path: git, realpath: realpathSync(git), subcommands: {
        status: ['--porcelain', '-s', '--short'],
        diff: ['--stat', '--name-only', '--cached'],
        log: ['--oneline', /^-[0-9]{1,4}$/],
        'rev-parse': ['HEAD', '--verify'],
      } },
      node: { kind: 'script', path: process.execPath, realpath: realpathSync(process.execPath) },
    },
  };
}

/**
 * Container sandbox (V2.1 §33.2): the same argv policy, but the command runs in a throw-away container instead of under
 * Seatbelt. Returns the `docker run` argv (no shell). policy.container = { image (pinned by digest), network, uid,
 * memory, cpus, pids, tmpSize }; the workspace is the only read-write mount.
 */
export function containerRunArgv(policy, cmd, { name } = {}) {
  const v = validateArgv(policy, cmd);
  if (!v.ok) return v;
  const c = policy.container, spec = policy.executables[cmd.executable];
  const argv = ['run', '--rm', ...(name ? ['--name', name] : []),
    '--read-only', '--tmpfs', `/tmp:rw,size=${c.tmpSize},noexec,nosuid,nodev`,
    '--user', `${c.uid}:${c.uid}`, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', String(c.pids), '--memory', c.memory, '--memory-swap', c.memory, '--cpus', String(c.cpus),
    '--network', c.network, '--workdir', '/workspace', '-v', `${realpathSync(policy.workspace)}:/workspace:rw`,
    ...(c.readOnlyMounts ?? []).flatMap(([host, inside]) => ['-v', `${host}:${inside}:ro`]),
    '--env', 'HOME=/workspace', '--env', 'LANG=C', '--env', 'TMPDIR=/tmp', '--env', 'PATH=/usr/local/bin:/usr/bin:/bin',
    ...Object.entries({ ...policy.env }).flatMap(([k, val]) => ['--env', `${k}=${val}`]),
    // --entrypoint: the image's own entrypoint (node:22-alpine ships a /bin/sh script) would put a shell in front of the
    // command; the executable is started directly instead (found by the container run, 2026-12-08).
    '--entrypoint', spec.path, c.image, ...(cmd.args ?? [])];
  return { ok: true, argv };
}
