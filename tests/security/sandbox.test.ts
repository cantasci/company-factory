// Runner on the Seatbelt backend (macOS) — the SPK-INT3 acceptance vectors (V2.1 §33.8) through the product Runner, plus
// the git attack vectors found while promoting (each with a negative control showing the attack is real outside the runner).
// The container backend has its own suite (container.test.ts).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, chmodSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { definePolicy, type CommandPolicy, type Command } from '../../src/security/argv.ts';
import { gitSpec } from '../../src/security/git.ts';
import { Runner, type RunOutcome, type ProcessResult, type ToolGate } from '../../src/security/runner.ts';
import { startEgressProxy, type EgressProxy, type EgressDecision } from '../../src/security/egress.ts';
import { factoryError, type FactoryError } from '../../src/contract/errors.ts';
import { loadRegistry, resolveFlags } from '../../src/flags/flags.ts';
import { flagsWith } from '../support/flags.ts';
import { tempDir } from '../support/tmp.ts';

const skip = process.platform === 'darwin' ? false : 'Seatbelt (sandbox-exec) is macOS only';
const root = tempDir('cf-s3-sbx-');
const W = join(root, 'ws'), OUT = join(root, 'outside'), SECRET_DIR = join(root, 'secret-dir'), TMP = join(root, 'tmp');
let upstream: http.Server, proxy: EgressProxy, policy: CommandPolicy, runner: Runner;
const proxyLog: EgressDecision[] = [];
let held: FactoryError | null = null;
const gate: ToolGate = { assertToolsEnabled: async () => held };
const F = (name: string, body: string) => writeFileSync(join(W, name), body);
const git = (...a: string[]) => execFileSync('/usr/bin/git', ['-C', W, ...a], { env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: 'pipe' }).toString();
const result = (o: RunOutcome): ProcessResult => { assert.ok(o.ok, JSON.stringify(o)); return o.result; };
const node = async (...args: string[]) => result(await runner.run({ executable: 'node', args }, { executionId: 'exec-1', timeoutMs: 15_000 }));
const code = (o: RunOutcome) => (o.ok ? 'OK' : o.error.code);

before(async () => {
  if (skip) return;
  for (const d of [W, OUT, SECRET_DIR, TMP]) mkdirSync(d, { recursive: true });
  writeFileSync(join(SECRET_DIR, 'key.txt'), 'TOP-SECRET');
  git('init', '-q'); F('a.txt', 'a\n'); git('add', 'a.txt'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a');
  F('net.mjs', `import net from 'node:net'; const s = net.connect(Number(process.argv[3]), process.argv[2]);
    s.on('connect', () => { console.log('CONNECTED'); s.end(); }); s.on('error', (e) => console.log('ERR ' + e.code));`);
  F('dns.mjs', `import dns from 'node:dns/promises'; dns.lookup('example.com').then((a) => console.log('RESOLVED ' + a.address), (e) => console.log('ERR ' + e.code));`);
  F('via-proxy.mjs', `import http from 'node:http'; const [port, url, method] = process.argv.slice(2);
    const r = http.request({ host: '127.0.0.1', port: Number(port), path: url, method }, (res) => { let b=''; res.on('data', d => b += d); res.on('end', () => console.log(res.statusCode + ' ' + b)); });
    r.on('error', (e) => console.log('ERR ' + e.code)); r.end();`);
  F('write.mjs', `import { writeFileSync } from 'node:fs'; try { writeFileSync(process.argv[2], 'x'); console.log('WROTE'); } catch (e) { console.log('ERR ' + e.code); }`);
  F('read.mjs', `import { readFileSync } from 'node:fs'; try { readFileSync(process.argv[2]); console.log('READ'); } catch (e) { console.log('ERR ' + e.code); }`);
  F('tree.mjs', `import { spawn } from 'node:child_process'; const c = spawn('/bin/sleep', ['30'], { stdio: 'ignore' }); console.log('GRANDCHILD ' + c.pid); setInterval(() => {}, 1000);`);
  F('flood.mjs', `const chunk = 'x'.repeat(65536); for (let i = 0; i < 200; i++) process.stdout.write(chunk); setInterval(() => {}, 1000);`);
  F('env.mjs', `console.log(JSON.stringify(Object.keys(process.env).sort()));`);
  F('mark.mjs', `import { writeFileSync } from 'node:fs'; writeFileSync('RAN-MARK', 'x');`);
  F('hook.sh', `#!/bin/sh\necho ran >> "${join(W, 'GIT-MARK')}"\ncat\n`); chmodSync(join(W, 'hook.sh'), 0o755);
  upstream = http.createServer((_q, s) => s.end('UPSTREAM-OK'));
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = (upstream.address() as net.AddressInfo).port;
  const map: Record<string, string[]> = { 'allowed.test': ['127.0.0.1'], 'rebind.test': ['10.0.0.5'], 'meta.test': ['169.254.169.254'] };
  proxy = await startEgressProxy({ allow: ['allowed.test', 'rebind.test', 'meta.test'], httpPorts: [80, upPort], exemptAddresses: ['127.0.0.1'],
    resolver: async (h) => { const a = map[h]; if (!a) throw new Error('nx'); return a; }, log: (e) => proxyLog.push(e) });
  policy = definePolicy({ workspace: W, tmp: TMP, proxyPort: proxy.port, denyRead: [SECRET_DIR],
    executables: { git: gitSpec(), node: { kind: 'script', path: process.execPath, extensions: ['.mjs'] } } });
  runner = new Runner({ policy, flags: flagsWith(['factory.sandbox.enforced'], { 'factory.sandbox.backend': 'seatbelt' }), gate });
});
after(async () => { if (skip) return; upstream.close(); await proxy.close(); });

test('execution is refused while factory.sandbox.enforced is off (the real defaults, and master on + module off)', { skip }, async () => {
  const cpolicy = definePolicy({ workspace: W, executables: { node: { kind: 'script', path: '/usr/local/bin/node', extensions: ['.mjs'] } },
    container: { image: 'node@sha256:' + 'a'.repeat(64), network: 'none', uid: 1000, memory: '64m', cpus: 0.5, pids: 32, tmpSize: '8m' } });
  const realDefaults = new Runner({ policy: cpolicy, flags: resolveFlags(loadRegistry()), gate });
  assert.equal(realDefaults.backend, 'container');
  assert.equal(code(await realDefaults.run({ executable: 'node', args: ['mark.mjs'] }, { executionId: 'e' })), 'SANDBOX_DISABLED');
  const moduleOff = new Runner({ policy, flags: flagsWith([], { 'factory.sandbox.backend': 'seatbelt' }), gate });
  assert.equal(code(await moduleOff.run({ executable: 'node', args: ['mark.mjs'] }, { executionId: 'e' })), 'SANDBOX_DISABLED');
  assert.equal(existsSync(join(W, 'RAN-MARK')), false);
});

test('policy refusals never reach the sandbox (COMMAND_DENIED)', { skip }, async () => {
  for (const cmd of [{ executable: 'bash', args: ['-c', 'id'] }, { executable: 'node', args: ['-e', '1'] }, { executable: 'git', args: ['constructor'] }] as Command[])
    assert.equal(code(await runner.run(cmd, { executionId: 'exec-1' })), 'COMMAND_DENIED', JSON.stringify(cmd));
});

test('file system: writes outside the workspace are blocked, inside allowed; secret directories unreadable', { skip }, async () => {
  assert.match((await node('write.mjs', 'ok.txt')).stdout, /WROTE/);
  assert.match((await node('write.mjs', join(OUT, 'nope.txt'))).stdout, /ERR EPERM/);
  assert.equal(existsSync(join(OUT, 'nope.txt')), false);
  assert.match((await node('read.mjs', join(SECRET_DIR, 'key.txt'))).stdout, /ERR EPERM/);
});

test('egress: direct connections and DNS blocked; only the proxy reachable; proxy decisions hold from inside the sandbox', { skip }, async () => {
  const up = String((upstream.address() as net.AddressInfo).port), pp = String(proxy.port);
  assert.match((await node('net.mjs', '127.0.0.1', up)).stdout, /ERR EPERM/);
  assert.match((await node('dns.mjs')).stdout, /^ERR /);
  assert.match((await node('net.mjs', '127.0.0.1', pp)).stdout, /CONNECTED/);
  assert.match((await node('via-proxy.mjs', pp, `http://allowed.test:${up}/x`, 'GET')).stdout, /^200 UPSTREAM-OK/);
  assert.match((await node('via-proxy.mjs', pp, `http://denied.test:${up}/x`, 'GET')).stdout, /^403 domain not allowlisted/);
  assert.match((await node('via-proxy.mjs', pp, `http://allowed.test:${up}/x`, 'POST')).stdout, /^405/);
  assert.match((await node('via-proxy.mjs', pp, `http://rebind.test:${up}/x`, 'GET')).stdout, /^403 resolves to a private/);
  assert.match((await node('via-proxy.mjs', pp, 'http://meta.test/latest/meta-data/', 'GET')).stdout, /^403 resolves to a private/);
  assert.match((await node('via-proxy.mjs', pp, `http://127.0.0.1:${up}/x`, 'GET')).stdout, /^403 IP literals/);
  assert.ok(proxyLog.filter((e) => e.decision === 'deny').length >= 5);
});

test('environment isolation: parent secrets are not inherited; only the runner-owned variables', { skip }, async () => {
  process.env.FAKE_PARENT_SECRET = 'sk-ant-api03-parentsecretparentsecret';
  try {
    const keys = JSON.parse((await node('env.mjs')).stdout) as string[];
    assert.deepEqual(keys.filter((k) => k !== '__CF_USER_TEXT_ENCODING'), ['HOME', 'LANG', 'PATH', 'TMPDIR']);
  } finally { delete process.env.FAKE_PARENT_SECRET; }
});

test('timeout kills the whole process tree; output limit truncates and kills; abortExecution cancels (§33.7 step 2)', { skip }, async () => {
  const t = result(await runner.run({ executable: 'node', args: ['tree.mjs'] }, { executionId: 'exec-1', timeoutMs: 1500 }));
  assert.equal(t.timedOut, true);
  assert.equal(t.succeeded, false);
  const gc = Number(/GRANDCHILD (\d+)/.exec(t.stdout)![1]);
  await new Promise((s) => setTimeout(s, 300));
  assert.throws(() => process.kill(gc, 0), /ESRCH/, 'grandchild must be gone');
  const f = result(await runner.run({ executable: 'node', args: ['flood.mjs'] }, { executionId: 'exec-1', timeoutMs: 10_000, maxOutputBytes: 1 << 20 }));
  assert.equal(f.truncated, true);
  assert.ok(f.stdout.length <= 1 << 20);
  const p = runner.run({ executable: 'node', args: ['tree.mjs'] }, { executionId: 'exec-abort', timeoutMs: 30_000 });
  await new Promise((s) => setTimeout(s, 700));
  assert.equal(runner.abortExecution('exec-abort'), 1);
  const a = result(await p);
  assert.equal(a.aborted, true);
  assert.equal(a.timedOut, false);
  assert.equal(runner.abortExecution('exec-abort'), 0, 'nothing left running');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 500);
  assert.equal(result(await runner.run({ executable: 'node', args: ['tree.mjs'] }, { executionId: 'exec-1', timeoutMs: 30_000, signal: ac.signal })).aborted, true);
});

test('the incident gate is checked before every command: a held execution runs nothing (§33.7 step 1)', { skip }, async () => {
  held = factoryError('EXECUTION_SECURITY_HOLD', 'conflict', 'held');
  try {
    assert.equal(code(await runner.run({ executable: 'node', args: ['mark.mjs'] }, { executionId: 'exec-1' })), 'EXECUTION_SECURITY_HOLD');
    assert.equal(existsSync(join(W, 'RAN-MARK')), false);
  } finally { held = null; }
  assert.equal(result(await runner.run({ executable: 'node', args: ['mark.mjs'] }, { executionId: 'exec-1' })).succeeded, true);
  rmSync(join(W, 'RAN-MARK'));
});

test('git with a clean repository config runs, with the hardening in front', { skip }, async () => {
  const s = result(await runner.run({ executable: 'git', args: ['status', '--porcelain'] }, { executionId: 'exec-1' }));
  assert.equal(s.succeeded, true, s.stderr);
  assert.equal(result(await runner.run({ executable: 'git', args: ['log', '--oneline', '-1'] }, { executionId: 'exec-1' })).succeeded, true);
});

test('promotion finding 11: repository config that makes git run a program is refused (each with a negative control)', { skip }, async () => {
  const mark = join(W, 'GIT-MARK');
  const attacks: { name: string; setup: () => void; undo: () => void; direct: string[]; cmd: string[] }[] = [
    { name: 'core.fsmonitor', setup: () => git('config', 'core.fsmonitor', join(W, 'hook.sh')), undo: () => git('config', '--unset', 'core.fsmonitor'),
      direct: ['status', '--porcelain'], cmd: ['status', '--porcelain'] },
    { name: 'diff.external', setup: () => { F('a.txt', 'changed\n'); git('config', 'diff.external', join(W, 'hook.sh')); }, undo: () => { git('config', '--unset', 'diff.external'); F('a.txt', 'a\n'); },
      direct: ['diff'], cmd: ['diff', '--stat'] },
    { name: 'filter.<driver>.clean', setup: () => { F('.gitattributes', '*.txt filter=x\n'); F('a.txt', 'changed\n'); git('config', 'filter.x.clean', join(W, 'hook.sh')); },
      undo: () => { git('config', '--unset', 'filter.x.clean'); rmSync(join(W, '.gitattributes')); F('a.txt', 'a\n'); }, direct: ['diff', '--stat'], cmd: ['diff', '--stat'] },
    { name: 'include.path', setup: () => { F('inc.cfg', `[core]\n\tfsmonitor = ${join(W, 'hook.sh')}\n`); git('config', 'include.path', join(W, 'inc.cfg')); },
      undo: () => { git('config', '--unset', 'include.path'); rmSync(join(W, 'inc.cfg')); }, direct: ['status', '--porcelain'], cmd: ['status', '--porcelain'] },
  ];
  for (const a of attacks) {
    a.setup();
    try {
      rmSync(mark, { force: true });
      try { git(...a.direct); } catch { /* an external diff may exit non-zero */ }
      assert.equal(existsSync(mark), true, `${a.name}: negative control — git outside the runner runs the program`);
      rmSync(mark, { force: true });
      const r = await runner.run({ executable: 'git', args: a.cmd }, { executionId: 'exec-1' });
      assert.equal(code(r), 'GIT_CONFIG_REFUSED', `${a.name}: ${JSON.stringify(r)}`);
      assert.equal(existsSync(mark), false, `${a.name}: nothing ran`);
    } finally { a.undo(); rmSync(mark, { force: true }); }
  }
  assert.equal(result(await runner.run({ executable: 'git', args: ['status', '--porcelain'] }, { executionId: 'exec-1' })).succeeded, true, 'clean again');
});

test('review R1: file contents under the home directory are unreadable (except the workspace and the executables)', { skip }, async () => {
  F('home.mjs', `import { readdirSync } from 'node:fs'; try { readdirSync(process.argv[2]); console.log('LISTED'); } catch (e) { console.log('ERR ' + e.code); }`);
  assert.match((await node('home.mjs', (await import('node:os')).homedir())).stdout, /ERR EPERM/);
});

test('review R8: an incident raised after the first gate check stops the command; abort before spawn cancels it', { skip }, async () => {
  let calls = 0;
  const flipping: ToolGate = { assertToolsEnabled: async () => (++calls >= 2 ? factoryError('EXECUTION_SECURITY_HOLD', 'conflict', 'raised meanwhile') : null) };
  const r = new Runner({ policy, flags: flagsWith(['factory.sandbox.enforced'], { 'factory.sandbox.backend': 'seatbelt' }), gate: flipping });
  assert.equal(code(await r.run({ executable: 'git', args: ['status', '--porcelain'] }, { executionId: 'exec-r8' })), 'EXECUTION_SECURITY_HOLD');
  assert.equal(calls, 2, 'checked before the preflight and again right before the command');
  const pending = runner.run({ executable: 'node', args: ['mark.mjs'] }, { executionId: 'exec-r8b' });
  assert.equal(runner.abortExecution('exec-r8b'), 1, 'registered before anything was awaited');
  assert.equal(code(await pending), 'COMMAND_ABORTED');
  assert.equal(existsSync(join(W, 'RAN-MARK')), false);
});

test('review R9: a nested repository (gitlink) cannot run programs from its own config', { skip }, async () => {
  const sub = join(W, 'sub'), mark = join(W, 'GIT-MARK');
  const gsub = (...a: string[]) => execFileSync('/usr/bin/git', ['-C', sub, ...a], { env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: 'pipe' });
  mkdirSync(sub);
  try {
    gsub('init', '-q'); writeFileSync(join(sub, 'f.txt'), 'f\n'); gsub('add', 'f.txt'); gsub('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'f');
    git('add', 'sub');
    writeFileSync(join(sub, '.gitattributes'), '*.txt filter=x\n'); gsub('config', 'filter.x.clean', join(W, 'hook.sh'));
    // same size, newer mtime: git must re-hash the file, which runs the clean filter
    const dirty = () => { writeFileSync(join(sub, 'f.txt'), 'g\n'); const t = new Date(Date.now() + 5000); utimesSync(join(sub, 'f.txt'), t, t); };
    dirty();
    rmSync(mark, { force: true });
    git('status', '--porcelain');
    assert.equal(existsSync(mark), true, 'negative control: git status outside the runner runs the nested repository filter');
    rmSync(mark, { force: true });
    for (const args of [['status', '--porcelain'], ['diff', '--stat']]) {
      dirty();
      const r = result(await runner.run({ executable: 'git', args }, { executionId: 'exec-1' }));
      assert.equal(r.succeeded, true, r.stderr);
      assert.equal(existsSync(mark), false, `${args.join(' ')}: nothing ran`);
    }
  } finally { git('rm', '-q', '-f', '--cached', 'sub'); rmSync(sub, { recursive: true, force: true }); rmSync(mark, { force: true }); }
});

test('review R10: a background child holding the output pipes does not hold the result (exit is reported, not a timeout)', { skip }, async () => {
  F('bg.mjs', `import { spawn } from 'node:child_process'; spawn('/bin/sleep', ['30'], { stdio: 'inherit' }).unref(); console.log('PARENT DONE');`);
  const t0 = Date.now();
  const r = result(await runner.run({ executable: 'node', args: ['bg.mjs'] }, { executionId: 'exec-1', timeoutMs: 20_000 }));
  assert.ok(Date.now() - t0 < 8000, `resolved after ${Date.now() - t0} ms`);
  assert.equal(r.timedOut, false);
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /PARENT DONE/);
  // Stated Seatbelt limit: a child that leaves the process group (setsid / detached) is not killed with the group.
  F('escape.mjs', `import { spawn } from 'node:child_process'; const c = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' }); c.unref(); console.log('ESCAPED ' + c.pid);`);
  const e = result(await runner.run({ executable: 'node', args: ['escape.mjs'] }, { executionId: 'exec-1', timeoutMs: 20_000 }));
  const pid = Number(/ESCAPED (\d+)/.exec(e.stdout)![1]);
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  if (alive) process.kill(pid, 'SIGKILL');
  assert.equal(alive, true, 'documents SPK-INT3 limit L5: Seatbelt cannot follow a detached child (the container backend can)');
});
