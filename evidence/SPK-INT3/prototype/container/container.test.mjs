// SPK-INT3 container run (V2.1 §33.2-33.3, §33.8; GAP-062). Needs Docker; not part of `npm test`.
// Run: node --no-warnings --test container/container.test.mjs   (see evidence/SPK-INT3/run-container.sh)
// Layout: sandbox network (internal) ← proxy → upstream network (internal). The hardened container is started from the
// argv policy (containerRunArgv) and can reach only the proxy. The negative control runs the same probes in a default
// container (root, writable root FS, no limits, on the default bridge + the upstream network).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, copyFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { containerRunArgv, validateArgv } from '../src/command.mjs';

const run = promisify(execFile);
const docker = async (...args) => (await run('docker', args, { maxBuffer: 16 << 20 })).stdout.trim();
const IMAGE = process.env.INT3_IMAGE ?? 'node@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694'; // node:22-alpine
const here = dirname(fileURLToPath(import.meta.url));
const proto = dirname(here);
const id = randomBytes(3).toString('hex');
const N = { sbx: `cf-int3-sbx-${id}`, up: `cf-int3-up-${id}`, upstream: `cf-int3-upstream-${id}`, proxy: `cf-int3-proxy-${id}` };
const ws = realpathSync(mkdtempSync(join(tmpdir(), 'int3-ws-')));
let upstreamIp, policy, hardened, control;
const parse = (out) => JSON.parse(/PROBES (.*)/.exec(out)[1]);

before(async () => {
  copyFileSync(join(here, 'probes.mjs'), join(ws, 'probes.mjs'));
  await docker('network', 'create', '--internal', N.sbx);
  await docker('network', 'create', '--internal', N.up);
  await docker('run', '-d', '--name', N.upstream, '--network', N.up, '--network-alias', 'upstream', '-v', `${here}:/probes:ro`, IMAGE, 'node', '/probes/upstream.mjs');
  await docker('run', '-d', '--name', N.proxy, '--network', N.up, '-v', `${proto}:/app:ro`, IMAGE, 'node', '/app/container/proxy-main.mjs');
  await docker('network', 'connect', '--alias', 'proxy', N.sbx, N.proxy);
  for (let i = 0; i < 40 && !(await docker('logs', N.proxy)).includes('PROXY READY'); i++) await new Promise((r) => setTimeout(r, 250));
  upstreamIp = await docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${N.up}").IPAddress}}`, N.upstream);
  policy = {
    workspace: ws, env: {},
    container: { image: IMAGE, network: N.sbx, uid: 1000, memory: '128m', cpus: 0.5, pids: 64, tmpSize: '16m', readOnlyMounts: [[here, '/probes']] },
    executables: { node: { kind: 'script', path: '/usr/local/bin/node' } },
  };
  const h = containerRunArgv(policy, { executable: 'node', args: ['probes.mjs', 'proxy', '3128', upstreamIp, '8080'] });
  assert.equal(h.ok, true, h.reason);
  hardened = parse(await docker(...h.argv));
  const ctrl = `cf-int3-control-${id}`;
  await docker('create', '--name', ctrl, '--network', 'bridge', '-v', `${ws}:/workspace`, '-v', `${here}:/probes`, '-w', '/workspace', IMAGE,
    'node', 'probes.mjs', N.proxy, '3128', upstreamIp, '8080');
  await docker('network', 'connect', N.up, ctrl);
  control = parse(await docker('start', '-a', ctrl));
  await docker('rm', '-f', ctrl);
  console.log('HARDENED ' + JSON.stringify(hardened));
  console.log('CONTROL  ' + JSON.stringify(control));
});
after(async () => {
  console.log((await docker('logs', N.proxy)).split('\n').filter((l) => l.startsWith('PROXY {')).join('\n'));
  await docker('rm', '-f', N.upstream, N.proxy).catch(() => {});
  await docker('network', 'rm', N.sbx, N.up).catch(() => {});
});

test('the container is started from the argv policy: same validator, no shell; disallowed commands never reach docker', () => {
  assert.match(containerRunArgv(policy, { executable: 'sh', args: ['-c', 'id'] }).reason, /executable not allowed/);
  assert.match(containerRunArgv(policy, { executable: 'node', args: ['-e', '1'] }).reason, /interpreter options/);
  assert.match(containerRunArgv(policy, { executable: 'node', args: ['../x.mjs'] }).reason, /script/);
  assert.equal(validateArgv(policy, { executable: 'node', args: ['probes.mjs'] }).ok, true);
});
test('non-root, no capabilities, no privilege escalation', () => {
  assert.equal(hardened.uid, 1000);
  assert.equal(hardened.cap_eff, '0000000000000000');
  assert.equal(hardened.no_new_privs, '1');
  assert.equal(control.uid, 0, 'control runs as root');
  assert.notEqual(control.cap_eff, '0000000000000000');
});
test('file system: only the workspace and a size-limited noexec /tmp are writable; host file system not visible', () => {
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
test('egress: no direct route to the upstream or the internet, no external DNS; only the proxy is reachable', () => {
  assert.match(hardened.direct_upstream, /^ERR /);
  assert.match(hardened.direct_internet, /^ERR /);
  assert.match(hardened.dns_external, /^ERR /);
  assert.equal(hardened.proxy_reachable, 'CONNECTED');
  assert.equal(control.direct_upstream, 'CONNECTED', 'control reaches the upstream directly');
});
test('egress proxy decisions are the same as under Seatbelt (allowlist, method, rebind, metadata, IP literal)', () => {
  assert.equal(hardened.proxy_allowed_get, '200 UPSTREAM-OK');
  assert.match(hardened.proxy_denied_domain, /^403 domain not allowlisted/);
  assert.match(hardened.proxy_post, /^405/);
  assert.match(hardened.proxy_rebind, /^403 resolves to a private/);
  assert.match(hardened.proxy_metadata, /^403 resolves to a private/);
  assert.match(hardened.proxy_ip_literal, /^403 IP literals/);
});
test('resource limits (macOS limit L2): CPU, memory and process count are enforced by cgroups', () => {
  assert.equal(hardened.cpu_max, '50000 100000');
  assert.equal(hardened.memory_max, String(128 * 1024 * 1024));
  assert.equal(hardened.pids_max, '64');
  assert.match(hardened.memory_hog, /^KILLED .*signal=SIGKILL/);
  assert.ok(hardened.fork_limit.failed > 0, JSON.stringify(hardened.fork_limit));
  assert.equal(control.memory_hog, 'ALLOCATED 512MiB');
  assert.equal(control.fork_limit.failed, 0);
});
test('environment: only the variables the policy sets plus the image\'s own ENV', () => {
  const allowed = ['HOME', 'HOSTNAME', 'LANG', 'PATH', 'TMPDIR', 'NODE_VERSION', 'YARN_VERSION'];
  assert.deepEqual(hardened.env_keys.filter((k) => !allowed.includes(k)), []);
});
test('stopping a hung command kills the whole process tree (the container is the process group)', async () => {
  const name = `cf-int3-hang-${id}`;
  const h = containerRunArgv(policy, { executable: 'node', args: ['probes.mjs'] }, { name });
  // Test fixture: replace the script argument with an inline hang (a child + grandchild that never exit).
  const argv = h.argv.slice(0, -1).concat(['-e', "require('child_process').spawn('/bin/sleep',['300']); setInterval(()=>{},1000)"]);
  const p = run('docker', argv).catch(() => {});
  for (let i = 0; i < 40; i++) { if ((await docker('ps', '-q', '--filter', `name=${name}`))) break; await new Promise((r) => setTimeout(r, 250)); }
  await new Promise((r) => setTimeout(r, 1000));
  assert.match(await docker('top', name), /sleep 300/);
  await docker('kill', name);
  await p;
  assert.equal(await docker('ps', '-aq', '--filter', `name=${name}`), '', 'container and all its processes are gone');
});
