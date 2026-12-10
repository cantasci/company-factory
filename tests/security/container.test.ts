// Runner on the container backend (V2.1 §33.2-33.3, §33.8): the SPK-INT3 container probes through the product Runner, the
// product egress proxy in its own container, and a negative control (a default container). Needs Docker: runs when
// CF_DOCKER_TESTS=1 (scripts/test-full.sh sets it), skipped otherwise.
// Layout: sandbox network (internal) ← proxy → upstream network (internal). Network note: only the negative-control
// container has a route out; its probes open one TCP connection to 1.1.1.1:443 (no data) and resolve example.com.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { definePolicy, type CommandPolicy } from '../../src/security/argv.ts';
import { Runner, type RunOutcome, type ProcessResult, type ToolGate } from '../../src/security/runner.ts';
import { flagsWith } from '../support/flags.ts';
import { tempDir } from '../support/tmp.ts';

const skip = process.env.CF_DOCKER_TESTS === '1' ? false : 'CF_DOCKER_TESTS not set: run scripts/test-full.sh';
const run = promisify(execFile);
const docker = async (...args: string[]) => (await run('docker', args, { maxBuffer: 16 << 20 })).stdout.trim();
const IMAGE = 'node@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694'; // node:22-alpine, node 22.23.5
const here = join(dirname(fileURLToPath(import.meta.url)), 'container');
const srcSecurity = fileURLToPath(new URL('../../src/security/', import.meta.url));
const id = randomBytes(3).toString('hex');
const N = { sbx: `cf-s3-sbx-${id}`, up: `cf-s3-up-${id}`, open: `cf-s3-open-${id}`, upstream: `cf-s3-upstream-${id}`, proxy: `cf-s3-proxy-${id}`, control: `cf-s3-control-${id}` };
const ws = tempDir('cf-s3-ws-');
const gate: ToolGate = { assertToolsEnabled: async () => null };
let upstreamIp = '', policy: CommandPolicy, runner: Runner;
let hardened: Record<string, any> = {}, control: Record<string, any> = {};
const parse = (out: string) => JSON.parse(/PROBES (.*)/.exec(out)![1]!) as Record<string, any>;
const result = (o: RunOutcome): ProcessResult => { assert.ok(o.ok, JSON.stringify(o)); return o.result; };
const cfg = (network: string) => ({ image: IMAGE, network, uid: 1000, memory: '128m', cpus: 0.5, pids: 64, tmpSize: '16m', readOnlyMounts: [[here, '/probes']] as [string, string][] });

before(async () => {
  if (skip) return;
  copyFileSync(join(here, 'probes.mjs'), join(ws, 'probes.mjs'));
  writeFileSync(join(ws, 'hang.mjs'), "import { spawn } from 'node:child_process'; spawn('/bin/sleep', ['300']); setInterval(() => {}, 1000);");
  writeFileSync(join(ws, 'flood.mjs'), "const c = 'x'.repeat(65536); for (let i = 0; i < 200; i++) process.stdout.write(c); setInterval(() => {}, 1000);");
  writeFileSync(join(ws, 'hello.mjs'), "console.log('HELLO ' + process.getuid());");
  await docker('network', 'create', '--internal', N.sbx);
  await docker('network', 'create', '--internal', N.up);
  await docker('network', 'create', N.open);
  await docker('run', '-d', '--name', N.upstream, '--network', N.up, '--network-alias', 'upstream', '-v', `${here}:/probes:ro`, IMAGE, 'node', '/probes/upstream.mjs');
  await docker('run', '-d', '--name', N.proxy, '--network', N.up, '-v', `${here}:/app:ro`, '-v', `${srcSecurity}:/src:ro`, IMAGE, 'node', '/app/proxy-main.mjs');
  await docker('network', 'connect', '--alias', 'proxy', N.sbx, N.proxy);
  for (let i = 0; i < 40 && !(await docker('logs', N.proxy)).includes('PROXY READY'); i++) await new Promise((r) => setTimeout(r, 250));
  assert.match(await docker('logs', N.proxy), /PROXY READY/, 'the product proxy started inside its container');
  upstreamIp = await docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${N.up}").IPAddress}}`, N.upstream);
  policy = definePolicy({ workspace: ws, container: cfg(N.sbx), executables: { node: { kind: 'script', path: '/usr/local/bin/node', extensions: ['.mjs'] } } });
  runner = new Runner({ policy, flags: flagsWith(['factory.sandbox.enforced']), gate });
  hardened = parse(result(await runner.run({ executable: 'node', args: ['probes.mjs', 'proxy', '3128', upstreamIp, '8080'] }, { executionId: 'c-1', timeoutMs: 120_000 })).stdout);
  await docker('create', '--name', N.control, '--network', 'bridge', '-v', `${ws}:/workspace`, '-v', `${here}:/probes`, '-w', '/workspace', IMAGE,
    'node', 'probes.mjs', N.proxy, '3128', upstreamIp, '8080');
  await docker('network', 'connect', N.up, N.control);
  control = parse(await docker('start', '-a', N.control));
  await docker('rm', '-f', N.control);
  console.log('HARDENED ' + JSON.stringify(hardened));
  console.log('CONTROL  ' + JSON.stringify(control));
});
after(async () => {
  if (skip) return;
  console.log((await docker('logs', N.proxy)).split('\n').filter((l) => l.startsWith('PROXY {')).join('\n'));
  await docker('rm', '-f', N.upstream, N.proxy, N.control).catch(() => {});
  await docker('network', 'rm', N.sbx, N.up, N.open).catch(() => {});
});

test('the container is started by the Runner from the argv policy; refusals never reach docker', { skip }, async () => {
  const hello = result(await runner.run({ executable: 'node', args: ['hello.mjs'] }, { executionId: 'c-1' }));
  assert.equal(hello.stdout.trim(), 'HELLO 1000');
  assert.match(hello.container ?? '', /^cf-run-[0-9a-f]{12}$/);
  for (const args of [['-e', '1'], ['../x.mjs'], ['/workspace/hello.mjs']]) {
    const r = await runner.run({ executable: 'node', args }, { executionId: 'c-1' });
    assert.ok(!r.ok && r.error.code === 'COMMAND_DENIED', JSON.stringify(args));
  }
});
test('a network that is not internal is refused before anything starts', { skip }, async () => {
  const open = new Runner({ policy: definePolicy({ ...policy, container: cfg(N.open) }), flags: flagsWith(['factory.sandbox.enforced']), gate });
  const r = await open.run({ executable: 'node', args: ['hello.mjs'] }, { executionId: 'c-1' });
  assert.ok(!r.ok && r.error.code === 'NETWORK_NOT_INTERNAL', JSON.stringify(r));
});
test('non-root, no capabilities, no privilege escalation', { skip }, () => {
  assert.equal(hardened.uid, 1000);
  assert.equal(hardened.cap_eff, '0000000000000000');
  assert.equal(hardened.no_new_privs, '1');
  assert.equal(control.uid, 0, 'control runs as root');
  assert.notEqual(control.cap_eff, '0000000000000000');
});
test('file system: only the workspace and a size-limited noexec /tmp are writable; host file system not visible', { skip }, () => {
  assert.equal(hardened.write_workspace, 'WROTE');
  assert.equal(hardened.write_tmp, 'WROTE');
  assert.equal(hardened.write_rootfs, 'ERR EROFS');
  assert.equal(hardened.write_probes_mount, 'ERR EROFS');
  assert.equal(hardened.host_users_visible, false);
  assert.equal(hardened.tmp_exec, 'ERR EACCES');
  assert.equal(hardened.disk_limit, 'ERR ENOSPC');
  assert.equal(control.write_rootfs, 'WROTE');
  assert.equal(control.write_probes_mount, 'WROTE');
  assert.equal(control.tmp_exec, 'RAN');
  assert.equal(control.disk_limit, 'WROTE 64MiB');
});
test('egress: no direct route to the upstream or the internet, no external DNS; only the proxy is reachable', { skip }, () => {
  assert.match(hardened.direct_upstream, /^ERR /);
  assert.match(hardened.direct_internet, /^ERR /);
  assert.match(hardened.dns_external, /^ERR /);
  assert.equal(hardened.proxy_reachable, 'CONNECTED');
  assert.equal(control.direct_upstream, 'CONNECTED', 'control reaches the upstream directly');
});
test('the product egress proxy decides from its own container (allowlist, method, rebind, metadata, IP literal)', { skip }, () => {
  assert.equal(hardened.proxy_allowed_get, '200 UPSTREAM-OK');
  assert.match(hardened.proxy_denied_domain, /^403 domain not allowlisted/);
  assert.match(hardened.proxy_post, /^405/);
  assert.match(hardened.proxy_rebind, /^403 resolves to a private/);
  assert.match(hardened.proxy_metadata, /^403 resolves to a private/);
  assert.match(hardened.proxy_ip_literal, /^403 IP literals/);
});
test('resource limits: CPU, memory and process count are enforced by cgroups', { skip }, () => {
  assert.equal(hardened.cpu_max, '50000 100000');
  assert.equal(hardened.memory_max, String(128 * 1024 * 1024));
  assert.equal(hardened.pids_max, '64');
  assert.match(hardened.memory_hog, /^KILLED .*signal=SIGKILL/);
  assert.ok(hardened.fork_limit.failed > 0, JSON.stringify(hardened.fork_limit));
  assert.equal(control.memory_hog, 'ALLOCATED 512MiB');
  assert.equal(control.fork_limit.failed, 0);
});
test("environment: only the runner's variables plus the image's own ENV", { skip }, () => {
  const allowed = ['HOME', 'HOSTNAME', 'LANG', 'PATH', 'TMPDIR', 'NODE_VERSION', 'YARN_VERSION'];
  assert.deepEqual(hardened.env_keys.filter((k: string) => !allowed.includes(k)), []);
});
test('timeout, abort and output limit stop the container and everything in it; no container is left behind', { skip }, async () => {
  const t = result(await runner.run({ executable: 'node', args: ['hang.mjs'] }, { executionId: 'c-1', timeoutMs: 3000 }));
  assert.equal(t.timedOut, true);
  const p = runner.run({ executable: 'node', args: ['hang.mjs'] }, { executionId: 'c-abort', timeoutMs: 120_000 });
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(runner.abortExecution('c-abort'), 1);
  const a = result(await p);
  assert.equal(a.aborted, true);
  const f = result(await runner.run({ executable: 'node', args: ['flood.mjs'] }, { executionId: 'c-1', timeoutMs: 60_000, maxOutputBytes: 1 << 20 }));
  assert.equal(f.truncated, true);
  await new Promise((r) => setTimeout(r, 1500));
  for (const name of [t.container!, a.container!, f.container!]) assert.equal(await docker('ps', '-aq', '--filter', `name=^${name}$`), '', `${name} removed`);
  assert.equal(existsSync(join(ws, 'probes.mjs')), true);
});
